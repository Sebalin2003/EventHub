import { useCallback, useEffect, useState } from 'react'
import type { Event, Order, CheckInRecord, UserProfile } from '../../types'
import BrandLogo from '../shared/BrandLogo'
import { scanTicket } from '../../api/checkin'
import QrScanner from '../shared/QrScanner'
import { accessToken } from '../../api/events'
import { fetchEventAttendees, ticketStatusLabel, type EventAttendeeList } from '../../api/backoffice'

type Props = {
  events: Event[]
  orders: Order[]
  currentUser: UserProfile
  checkIns: CheckInRecord[]
  onCheckIn: (record: CheckInRecord) => void
  onLogout: () => void
}

const RESULT_META: Record<CheckInRecord['result'], { label: string; bg: string; color: string; icon: string }> = {
  ENTRADA_VALIDA: { label: 'Entrada válida', bg: '#e6f4ea', color: '#1a6e2e', icon: '✓' },
  ENTRADA_YA_UTILIZADA: { label: 'Entrada ya utilizada', bg: '#fff3cd', color: '#7d5c00', icon: '⚠' },
  ENTRADA_INVALIDA: { label: 'Entrada inválida', bg: '#fde8e8', color: '#a02020', icon: '✕' },
  ENTRADA_EVENTO_INCORRECTO: { label: 'Evento incorrecto', bg: '#fde8e8', color: '#a02020', icon: '✕' },
}

export default function StaffPortal({ events, orders, currentUser, checkIns, onCheckIn, onLogout }: Props) {
  const [selectedEventId, setSelectedEventId] = useState<string>('')
  const [scanInput, setScanInput] = useState('')
  const [lastResult, setLastResult] = useState<(CheckInRecord & { flash: boolean }) | null>(null)

  const [attendeeList, setAttendeeList] = useState<EventAttendeeList | null>(null)
  const [attendeeError, setAttendeeError] = useState('')
  const [search, setSearch] = useState('')
  const [scannerOpen, setScannerOpen] = useState(false)

  const published = events.filter(e => e.status === 'publicado')
  const ev = published.find(e => e.id === selectedEventId)
  const allTickets = orders.flatMap(o => o.tickets)
  const eventTickets = allTickets.filter(ticket => ticket.eventId === selectedEventId)
  const checkedInIds = new Set(checkIns.filter(c => c.result === 'ENTRADA_VALIDA').map(c => c.ticketId))

  // Lista de ingreso real (API): incluye compras hechas desde cualquier dispositivo. Sin sesión con la API
  // (modo demo sin backend) se usan los datos locales.
  const loadAttendees = useCallback((eventId: string) => {
    if (!eventId || !accessToken()) return
    fetchEventAttendees(eventId)
      .then(list => { setAttendeeList(list); setAttendeeError('') })
      .catch(() => setAttendeeError('No se pudo cargar la lista de asistentes.'))
  }, [])
  useEffect(() => {
    setAttendeeList(null)
    setSearch('')
    if (ev) loadAttendees(ev.apiId ?? ev.id)
  }, [ev?.id, ev?.apiId, loadAttendees])

  const totalTickets = attendeeList ? attendeeList.total : eventTickets.length
  const checkedInCount = attendeeList ? attendeeList.checkedIn : checkedInIds.size
  const term = search.trim().toLowerCase()
  const visibleAttendees = (attendeeList?.attendees ?? [])
    .filter(attendee => !term || attendee.holderName.toLowerCase().includes(term) || attendee.code.toLowerCase().includes(term))

  function handleScan(e: React.FormEvent) {
    e.preventDefault()
    void validateCode(scanInput)
  }

  // Valida un código tipeado o leído del QR (cámara o imagen subida): la API decide si la entrada es válida.
  async function validateCode(rawCode: string) {
    const code = rawCode.trim()
    if (!code || !selectedEventId) return
    try {
      const apiResult = await scanTicket(code, selectedEventId)
      const ticket = allTickets.find(t => t.id === apiResult.ticketId || t.qrCode === code)
      const attendee = attendeeList?.attendees.find(item => item.ticketId === apiResult.ticketId || item.code === apiResult.code)
      const record: CheckInRecord = {
        id: `ci${Date.now()}`,
        ticketId: apiResult.ticketId,
        eventId: selectedEventId,
        attendeeName: attendee?.holderName ?? ticket?.holderName ?? 'Titular de API',
        ticketType: attendee?.ticketType ?? ticket?.ticketTypeName ?? '—',
        checkedInAt: apiResult.scannedAt ?? new Date().toISOString(),
        result: 'ENTRADA_VALIDA',
      }
      onCheckIn({ ...record, operatorId: currentUser.id })
      setLastResult({ ...record, flash: true })
    } catch (caught) {
      const message = caught instanceof Error ? caught.message : 'Escaneo rechazado'
      const alreadyUsed = /ya fue utilizada|SCANNED|USED/i.test(message)
      const record: CheckInRecord = {
        id: `ci${Date.now()}`,
        ticketId: code,
        eventId: selectedEventId,
        attendeeName: 'Desconocido',
        ticketType: '—',
        checkedInAt: new Date().toISOString(),
        result: alreadyUsed ? 'ENTRADA_YA_UTILIZADA' : /otro evento/i.test(message) ? 'ENTRADA_EVENTO_INCORRECTO' : 'ENTRADA_INVALIDA',
      }
      onCheckIn({ ...record, operatorId: currentUser.id })
      setLastResult({ ...record, flash: true })
    }
    setScanInput('')
    if (ev) loadAttendees(ev.apiId ?? ev.id)
    setTimeout(() => setLastResult(null), 5000)
  }

  return (
    <div style={{ minHeight: '100vh', backgroundColor: 'var(--color-primary)', fontFamily: 'var(--font-body)' }}>
      {/* Header */}
      <div style={{ backgroundColor: 'rgba(0,0,0,0.2)', padding: '1rem 1.5rem', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
        <BrandLogo subtitle="Staff" />
        <div style={{ display: 'flex', alignItems: 'center', gap: '1rem' }}>
          <span style={{ fontSize: '0.8rem', color: 'rgba(245,243,238,0.65)' }}>{currentUser.name}</span>
          <button onClick={onLogout} style={{ background: 'none', border: '1px solid rgba(255,255,255,0.25)', borderRadius: 2, padding: '0.3rem 0.7rem', color: 'rgba(245,243,238,0.65)', fontFamily: 'var(--font-body)', fontSize: '0.75rem', cursor: 'pointer' }}>Salir</button>
        </div>
      </div>

      <div style={{ maxWidth: 480, margin: '0 auto', padding: '2rem 1.25rem' }}>
        {/* Select event */}
        {!selectedEventId ? (
          <div>
            <h1 style={{ fontFamily: 'var(--font-display)', fontSize: '1.8rem', fontWeight: 600, letterSpacing: '-0.02em', color: '#F5F3EE', margin: '0 0 0.5rem' }}>Seleccionar evento</h1>
            <p style={{ color: 'rgba(245,243,238,0.55)', marginBottom: '1.5rem', fontSize: '0.875rem' }}>Elige el evento en el que realizarás el control de acceso.</p>
            <div style={{ display: 'flex', flexDirection: 'column', gap: '0.75rem' }}>
              {published.map(ev => (
                <button key={ev.id} onClick={() => setSelectedEventId(ev.id)} style={{
                  display: 'flex', alignItems: 'center', gap: '1rem', padding: '1rem 1.25rem',
                  backgroundColor: 'rgba(255,255,255,0.08)', border: '1px solid rgba(255,255,255,0.15)',
                  borderRadius: 'var(--radius)', cursor: 'pointer', textAlign: 'left', transition: 'background 0.15s',
                }}
                  onMouseEnter={e => (e.currentTarget.style.backgroundColor = 'rgba(255,255,255,0.14)')}
                  onMouseLeave={e => (e.currentTarget.style.backgroundColor = 'rgba(255,255,255,0.08)')}>
                  <div style={{ flex: 1 }}>
                    <p style={{ margin: 0, fontWeight: 600, fontSize: '0.9rem', color: '#F5F3EE' }}>{ev.title}</p>
                    <p style={{ margin: '0.15rem 0 0', fontSize: '0.75rem', color: 'rgba(245,243,238,0.72)' }}>{new Date(ev.date).toLocaleDateString('es', { weekday: 'short', day: 'numeric', month: 'short' })} · {ev.city}</p>
                  </div>
                  <span style={{ color: 'var(--color-accent-soft)', fontSize: '1.2rem' }}>→</span>
                </button>
              ))}
            </div>
          </div>
        ) : (
          <div>
            {/* Event header */}
            <div style={{ marginBottom: '1.5rem', display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between' }}>
              <div>
                <button onClick={() => { setSelectedEventId(''); setLastResult(null) }} style={{ background: 'none', border: 'none', color: 'rgba(245,243,238,0.72)', fontFamily: 'var(--font-mono)', fontSize: '0.7rem', cursor: 'pointer', padding: 0, marginBottom: '0.5rem', letterSpacing: '0.05em' }}>← Cambiar evento</button>
                <h2 style={{ fontFamily: 'var(--font-display)', fontSize: '1.3rem', fontWeight: 600, letterSpacing: '-0.02em', color: '#F5F3EE', margin: 0, lineHeight: 1.2 }}>{ev?.title}</h2>
                <p style={{ margin: '0.2rem 0 0', fontSize: '0.78rem', color: 'rgba(245,243,238,0.72)' }}>{ev?.venueName} · {ev?.city}</p>
              </div>
            </div>

            {/* Stats */}
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0.75rem', marginBottom: '1.5rem' }}>
              <div style={{ backgroundColor: 'rgba(255,255,255,0.08)', border: '1px solid rgba(255,255,255,0.12)', borderRadius: 'var(--radius)', padding: '1.1rem', textAlign: 'center' }}>
                <p style={{ margin: 0, fontFamily: 'var(--font-display)', fontSize: '2.2rem', fontWeight: 700, color: '#7EDEA0', lineHeight: 1 }}>{checkedInCount}</p>
                <p style={{ margin: '0.3rem 0 0', fontFamily: 'var(--font-mono)', fontSize: '0.62rem', color: 'rgba(245,243,238,0.72)', textTransform: 'uppercase', letterSpacing: '0.08em' }}>Ingresados</p>
              </div>
              <div style={{ backgroundColor: 'rgba(255,255,255,0.08)', border: '1px solid rgba(255,255,255,0.12)', borderRadius: 'var(--radius)', padding: '1.1rem', textAlign: 'center' }}>
                <p style={{ margin: 0, fontFamily: 'var(--font-display)', fontSize: '2.2rem', fontWeight: 700, color: '#F5F3EE', lineHeight: 1 }}>{totalTickets}</p>
                <p style={{ margin: '0.3rem 0 0', fontFamily: 'var(--font-mono)', fontSize: '0.62rem', color: 'rgba(245,243,238,0.72)', textTransform: 'uppercase', letterSpacing: '0.08em' }}>Total</p>
              </div>
            </div>

            {/* Last result feedback */}
            {lastResult && (() => {
              const meta = RESULT_META[lastResult.result]
              return (
                <div style={{ backgroundColor: meta.bg, border: `2px solid ${meta.color}`, borderRadius: 'var(--radius)', padding: '1.25rem', textAlign: 'center', marginBottom: '1.25rem' }}>
                  <p style={{ margin: 0, fontSize: '2.5rem', lineHeight: 1 }}>{meta.icon}</p>
                  <p style={{ margin: '0.4rem 0 0.1rem', fontWeight: 800, fontSize: '1.1rem', color: meta.color }}>{meta.label}</p>
                  {lastResult.attendeeName !== 'Desconocido' && <p style={{ margin: 0, fontSize: '0.875rem', color: meta.color, fontWeight: 600 }}>{lastResult.attendeeName}</p>}
                  {lastResult.ticketType !== '—' && <p style={{ margin: '0.1rem 0 0', fontSize: '0.75rem', color: meta.color, opacity: 0.8 }}>{lastResult.ticketType}</p>}
                </div>
              )
            })()}

            {/* Scanner input */}
            <form onSubmit={handleScan} style={{ marginBottom: '1.5rem' }}>
              <label style={{ display: 'block', fontFamily: 'var(--font-mono)', fontSize: '0.65rem', letterSpacing: '0.1em', textTransform: 'uppercase', color: 'rgba(245,243,238,0.72)', marginBottom: '0.5rem' }}>Escanear código QR o introducir ID</label>
              <div style={{ display: 'flex', gap: '0.5rem' }}>
                <input value={scanInput} onChange={e => setScanInput(e.target.value)}
                  placeholder="TKT-xxx..."
                  autoFocus
                  style={{ flex: 1, padding: '0.85rem 1rem', border: 'none', borderRadius: 'var(--radius)', fontFamily: 'var(--font-mono)', fontSize: '1rem', outline: 'none', backgroundColor: 'rgba(255,255,255,0.12)', color: '#F5F3EE' }} />
                <button type="submit" style={{ padding: '0.85rem 1.1rem', border: 'none', borderRadius: 'var(--radius)', backgroundColor: 'var(--color-accent)', color: '#fff', fontFamily: 'var(--font-body)', fontWeight: 700, fontSize: '0.9rem', cursor: 'pointer', whiteSpace: 'nowrap' }}>
                  Validar
                </button>
              </div>
              <button type="button" onClick={() => setScannerOpen(true)} style={{ display: 'block', width: '100%', marginTop: '0.6rem', padding: '0.75rem 1rem', border: '1px solid rgba(255,255,255,0.3)', borderRadius: 'var(--radius)', backgroundColor: 'transparent', color: '#F5F3EE', fontFamily: 'var(--font-body)', fontWeight: 600, fontSize: '0.9rem', cursor: 'pointer' }}>Escanear con la cámara</button>
            </form>
            {scannerOpen && <QrScanner onDetected={code => { void validateCode(code) }} onClose={() => setScannerOpen(false)} />}

            {/* Lista de ingreso (API) */}
            {attendeeError && <p role="alert" style={{ margin: '0 0 1rem', color: '#FFB4B4', fontSize: '0.8rem' }}>{attendeeError}</p>}
            {attendeeList && (
              <section aria-label="Lista de asistentes" style={{ backgroundColor: 'rgba(0,0,0,0.2)', borderRadius: 'var(--radius)', overflow: 'hidden', marginBottom: '1.25rem' }}>
                <div style={{ padding: '0.6rem 1rem', borderBottom: '1px solid rgba(255,255,255,0.08)', display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '0.75rem' }}>
                  <p style={{ margin: 0, fontFamily: 'var(--font-mono)', fontSize: '0.62rem', color: 'rgba(245,243,238,0.72)', letterSpacing: '0.08em', textTransform: 'uppercase' }}>Asistentes ({attendeeList.attendees.length})</p>
                  <button type="button" onClick={() => ev && loadAttendees(ev.apiId ?? ev.id)} style={{ background: 'none', border: '1px solid rgba(255,255,255,0.2)', borderRadius: 2, padding: '0.2rem 0.55rem', color: 'rgba(245,243,238,0.72)', fontFamily: 'var(--font-mono)', fontSize: '0.62rem', cursor: 'pointer' }}>Actualizar</button>
                </div>
                {attendeeList.attendees.length > 0 && (
                  <input value={search} onChange={e => setSearch(e.target.value)} placeholder="Buscar por nombre o código..." aria-label="Buscar asistente"
                    style={{ display: 'block', width: '100%', boxSizing: 'border-box', padding: '0.6rem 1rem', border: 'none', borderBottom: '1px solid rgba(255,255,255,0.08)', backgroundColor: 'rgba(255,255,255,0.06)', color: '#F5F3EE', fontFamily: 'var(--font-body)', fontSize: '0.82rem', outline: 'none' }} />
                )}
                {/* Enfocable para poder desplazar la lista con el teclado (WCAG: scrollable-region-focusable). */}
                <div role="group" aria-label="Asistentes del evento" tabIndex={0} style={{ maxHeight: 280, overflowY: 'auto' }}>
                  {attendeeList.attendees.length === 0 ? (
                    <p style={{ margin: 0, padding: '1rem', fontSize: '0.82rem', color: 'rgba(245,243,238,0.72)', fontStyle: 'italic' }}>Todavía no hay entradas vendidas para este evento.</p>
                  ) : visibleAttendees.map(attendee => {
                    const status = ticketStatusLabel(attendee.status)
                    const usedAt = attendee.scannedAt ? new Date(attendee.scannedAt).toLocaleTimeString('es', { hour: '2-digit', minute: '2-digit' }) : ''
                    const badge = status === 'usado'
                      ? { label: usedAt ? `Ingresó ${usedAt}` : 'Ingresó', color: '#7EDEA0' }
                      : status === 'cancelado' ? { label: 'Cancelada', color: '#FFB4B4' } : { label: 'Pendiente', color: 'rgba(245,243,238,0.72)' }
                    return (
                      <div key={attendee.ticketId} style={{ padding: '0.65rem 1rem', borderBottom: '1px solid rgba(255,255,255,0.06)', display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '0.75rem' }}>
                        <div style={{ minWidth: 0 }}>
                          <p style={{ margin: 0, fontSize: '0.85rem', fontWeight: 600, color: '#F5F3EE' }}>{attendee.holderName}</p>
                          <p style={{ margin: '0.1rem 0 0', fontFamily: 'var(--font-mono)', fontSize: '0.68rem', color: 'rgba(245,243,238,0.72)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{attendee.code}{attendee.ticketType ? ` · ${attendee.ticketType}` : ''}</p>
                        </div>
                        <span style={{ flexShrink: 0, fontFamily: 'var(--font-mono)', fontSize: '0.68rem', color: badge.color }}>{badge.label}</span>
                      </div>
                    )
                  })}
                </div>
              </section>
            )}

            {/* Recent log */}
            {checkIns.length > 0 && (
              <div style={{ backgroundColor: 'rgba(0,0,0,0.2)', borderRadius: 'var(--radius)', overflow: 'hidden' }}>
                <p style={{ margin: 0, padding: '0.6rem 1rem', fontFamily: 'var(--font-mono)', fontSize: '0.62rem', color: 'rgba(245,243,238,0.72)', letterSpacing: '0.08em', textTransform: 'uppercase', borderBottom: '1px solid rgba(255,255,255,0.08)' }}>Últimos accesos</p>
                {[...checkIns].reverse().slice(0, 5).map(ci => (
                  <div key={ci.id} style={{ padding: '0.75rem 1rem', borderBottom: '1px solid rgba(255,255,255,0.06)', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                    <div>
                      <p style={{ margin: 0, fontSize: '0.85rem', fontWeight: 600, color: '#F5F3EE' }}>{ci.attendeeName}</p>
                      <p style={{ margin: '0.1rem 0 0', fontFamily: 'var(--font-mono)', fontSize: '0.68rem', color: 'rgba(245,243,238,0.72)' }}>{ci.ticketId}</p>
                    </div>
                    <p style={{ margin: 0, fontFamily: 'var(--font-mono)', fontSize: '0.72rem', color: '#7EDEA0' }}>{new Date(ci.checkedInAt).toLocaleTimeString('es', { hour: '2-digit', minute: '2-digit' })}</p>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  )
}
