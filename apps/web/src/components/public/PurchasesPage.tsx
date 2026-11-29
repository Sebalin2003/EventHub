import { useEffect, useState } from 'react'
import type { DemoAction } from '../../demoStore'
import { formatMoney } from '../../demoStore'
import type { Event, Order, Refund, UserProfile } from '../../types'
import { Breadcrumb, EmptyState, StatusBadge, useToast } from '../shared/Ui'
import { getOrders, type ApiOrder } from '../../api/orders'

type Props = {
  orders: Order[]
  events: Event[]
  currentUser: UserProfile
  dispatch: React.Dispatch<DemoAction>
  onHome: () => void
  onTickets: () => void
}

function isEligible(order: Order, event?: Event) {
  const policy = order.refundPolicySnapshot
  if (!event || order.status !== 'confirmado' || !policy?.refundable) return false
  return new Date(event.date).getTime() - Date.now() >= policy.cutoffHours * 60 * 60 * 1000
}

export default function PurchasesPage({ orders, events, currentUser, dispatch, onHome, onTickets }: Props) {
  const { notify } = useToast()
  const [expanded, setExpanded] = useState<string | null>(orders[0]?.id ?? null)
  const [refundOrder, setRefundOrder] = useState<string | null>(null)
  const [confirmed, setConfirmed] = useState(false)
  const [outcome, setOutcome] = useState<'approved' | 'failed'>('approved')
  const [apiOrders, setApiOrders] = useState<ApiOrder[]>([])
  useEffect(() => {
    if (!localStorage.getItem('eventhub-access-token')) return
    getOrders().then(setApiOrders).catch(error => notify(error instanceof Error ? error.message : 'No se pudieron cargar las compras', 'error'))
  }, [])
  const statusMap: Record<ApiOrder['status'], Order['status']> = {
    pending: 'pendiente',
    processing: 'pendiente',
    paid: 'confirmado',
    cancelled: 'cancelado',
    refunded: 'reembolsado',
  }
  const apiMapped: Order[] = apiOrders.map(apiOrder => {
    const first = apiOrder.items[0]
    const event = events.find(item => item.id === first?.eventId || item.apiId === first?.eventId)
    const totalCents = Math.round(Number(apiOrder.total) * 100)
    const unitCents = Math.round(Number(first?.unitPrice ?? 0) * 100)
    return {
      id: apiOrder.id,
      userId: apiOrder.userId,
      eventId: first?.eventId ?? '',
      ticketTypeId: first?.ticketTypeId ?? '',
      ticketTypeName: first?.ticketType ?? 'Entrada',
      quantity: first?.quantity ?? 0,
      unitPrice: unitCents / 100,
      serviceFee: 0,
      total: totalCents / 100,
      unitPriceCents: unitCents,
      subtotalCents: unitCents * (first?.quantity ?? 0),
      serviceFeeCents: 0,
      totalCents,
      status: statusMap[apiOrder.status],
      purchasedAt: apiOrder.createdAt,
      refundPolicySnapshot: event?.refundPolicy,
      tickets: [],
    }
  })
  const sourceOrders = apiMapped.length ? apiMapped : orders
  const apiOrderIds = new Set(apiMapped.map(order => order.id))
  const sorted = [...sourceOrders].sort((a, b) => new Date(b.purchasedAt).getTime() - new Date(a.purchasedAt).getTime())

  function requestRefund(order: Order) {
    const paidCents = order.totalCents ?? Math.round(order.total * 100)
    const percentage = order.refundPolicySnapshot?.percentage ?? 0
    const refundCents = Math.round(paidCents * percentage / 100)
    const refund: Refund = {
      id: `refund-${crypto.randomUUID()}`,
      orderId: order.id,
      requestedAt: new Date().toISOString(),
      paidCents,
      deductionCents: paidCents - refundCents,
      refundCents,
      destination: 'Medio de pago original',
      status: outcome,
      idempotencyKey: `refund-${order.id}-${crypto.randomUUID()}`,
    }
    dispatch({ type: 'REFUND_ORDER', refund, actorLabel: currentUser.name })
    setRefundOrder(null)
    setConfirmed(false)
    if (outcome === 'approved') notify(`Reembolso aprobado por ${formatMoney(refundCents)}.`, 'success')
    else notify('El proveedor rechazó el reembolso. La orden continúa confirmada y puedes reintentar.', 'error')
  }

  return <main className="page-shell page-section narrow-page">
    <Breadcrumb items={[{ label: 'Inicio', onClick: onHome }, { label: 'Mis compras' }]} />
    <div className="page-heading"><h1>Mis compras</h1><p>Consulta cada orden, sus entradas y el historial de cancelación.</p></div>
    {sorted.length === 0 ? <EmptyState title="Todavía no hay compras" message="Cuando confirmes una orden podrás consultar aquí todos sus importes y entradas." action="Volver al inicio" onAction={onHome} /> :
      <div className="purchase-list">{sorted.map(order => {
        const event = events.find(item => item.id === order.eventId || item.apiId === order.eventId)
        const open = expanded === order.id
        const policy = order.refundPolicySnapshot
        // Las órdenes reales (API) se reembolsan solo desde administración u organización (Eje D):
        // el comprador no ve el reembolso local de la demo, que no cambiaría nada en el backend.
        const fromApi = apiOrderIds.has(order.id)
        const eligible = !fromApi && isEligible(order, event)
        const ticketCount = fromApi ? order.quantity : order.tickets.length
        const paidCents = order.totalCents ?? Math.round(order.total * 100)
        const refundCents = Math.round(paidCents * (policy?.percentage ?? 0) / 100)
        return <article className="purchase" key={order.id}>
          <button className="purchase__summary" aria-expanded={open} onClick={() => setExpanded(open ? null : order.id)}><span><small>Orden #{order.id}</small><strong>{event?.title ?? 'Evento'}</strong><span>{new Date(order.purchasedAt).toLocaleString('es-AR', { dateStyle: 'medium', timeStyle: 'short' })}</span></span><StatusBadge tone={order.status === 'confirmado' ? 'success' : order.status === 'reembolsado' ? 'info' : 'danger'}>{order.status}</StatusBadge><b>{formatMoney(paidCents)}</b><span aria-hidden="true">{open ? '−' : '+'}</span></button>
          {open && <div className="purchase__detail">
            <dl className="money-breakdown"><div><dt>{order.ticketTypeName} × {order.quantity}</dt><dd>{formatMoney(order.subtotalCents ?? Math.round(order.unitPrice * order.quantity * 100))}</dd></div>{order.items?.[0]?.seatLabels.length ? <div><dt>Localidades</dt><dd>{order.items[0].seatLabels.join('; ')}</dd></div> : null}<div><dt>Cargos</dt><dd>{formatMoney(order.serviceFeeCents ?? Math.round(order.serviceFee * 100))}</dd></div><div className="total"><dt>Total</dt><dd>{formatMoney(paidCents)}</dd></div></dl>
            <div className="purchase__actions"><button className="button button--ghost" onClick={onTickets}>Ver {ticketCount} {ticketCount === 1 ? 'entrada' : 'entradas'}</button>{eligible && refundOrder !== order.id && <button className="button button--danger" onClick={() => { setRefundOrder(order.id); setConfirmed(false) }}>Solicitar cancelación</button>}{fromApi && order.status === 'confirmado' && <p className="policy-note">Para cancelar o reembolsar esta compra, contactá al organizador del evento: el reembolso lo procesa la organización y cancela las entradas.</p>}{!fromApi && !eligible && order.status === 'confirmado' && <p className="policy-note">Esta orden no cumple actualmente la política de reembolso: {policy?.label}</p>}</div>
            {refundOrder === order.id && <section className="refund-panel"><h2>Confirmar cancelación y reembolso</h2><p>Esta acción cancela todas las entradas de la orden y no puede deshacerse.</p><dl><div><dt>Importe pagado</dt><dd>{formatMoney(paidCents)}</dd></div><div><dt>Deducciones</dt><dd>{formatMoney(paidCents - refundCents)}</dd></div><div className="total"><dt>A devolver</dt><dd>{formatMoney(refundCents)}</dd></div><div><dt>Destino</dt><dd>Medio de pago original</dd></div></dl><label className="demo-control">Resultado de demostración<select value={outcome} onChange={event => setOutcome(event.target.value as typeof outcome)}><option value="approved">Reembolso aprobado</option><option value="failed">Error del proveedor</option></select></label><label className="irreversible-check"><input type="checkbox" checked={confirmed} onChange={event => setConfirmed(event.target.checked)} />Confirmo que quiero cancelar estas entradas.</label><div><button className="button button--danger" disabled={!confirmed} onClick={() => requestRefund(order)}>Confirmar cancelación</button><button className="button button--ghost" onClick={() => setRefundOrder(null)}>Volver</button></div></section>}
          </div>}
        </article>
      })}</div>}
  </main>
}
