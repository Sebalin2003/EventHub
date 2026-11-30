import { useEffect, useMemo, useRef, useState } from 'react'
import type { DemoAction } from '../../demoStore'
import { activeHolds, effectiveAvailability, formatMoney, isSeatUnavailable } from '../../demoStore'
import type { CheckoutSelection, DemoState, Event, Hold, Order, PaymentAttempt, Seat, Ticket, UserProfile } from '../../types'
import { Breadcrumb, StatusBadge, useToast } from '../shared/Ui'
import { useI18n } from '../../i18n'
import { ApiProblemError, createMercadoPagoPreference, createOrder, payOrder } from '../../api/orders'
import { formatCardNumber, formatCvv, formatExpiryInput, onlyDigits, validateCard, type CardErrors, type CardField, type CardForm } from '../../cardValidation'

type Props = {
  state: DemoState
  event: Event
  currentUser: UserProfile
  dispatch: React.Dispatch<DemoAction>
  onComplete: (orderId: string) => void
  onCancel: () => void
  onHome: () => void
}

type Step = 'select' | 'payment' | 'processing'
function SeatButton({ seat, status, onToggle }: { seat: Seat; status: 'available' | 'selected' | 'hold' | 'sold'; onToggle: () => void }) {
  const unavailable = status === 'hold' || status === 'sold'
  const label = `Fila ${seat.row}, asiento ${seat.number}, ${status === 'hold' ? 'en HOLD' : status === 'sold' ? 'vendido' : status === 'selected' ? 'seleccionado' : 'disponible'}`
  return <button type="button" className={`seat seat--${status}`} disabled={unavailable} aria-pressed={status === 'selected'} aria-label={label} onClick={onToggle}>{seat.number}</button>
}

export default function CheckoutPage({ state, event, currentUser, dispatch, onComplete, onCancel, onHome }: Props) {
  const { notify } = useToast()
  const { t, locale } = useI18n()
  const [step, setStep] = useState<Step>('select')
  const [ticketTypeId, setTicketTypeId] = useState('')
  const [quantity, setQuantity] = useState(1)
  const [seatIds, setSeatIds] = useState<string[]>([])
  const [hold, setHold] = useState<Hold | null>(null)
  const [timeLeft, setTimeLeft] = useState(0)
  const [payMethod, setPayMethod] = useState('card')
  const [error, setError] = useState('')
  const [cardNumber, setCardNumber] = useState('')
  const [cardName, setCardName] = useState('')
  const [cardExpiry, setCardExpiry] = useState('')
  const [cardCvv, setCardCvv] = useState('')
  const [cardErrors, setCardErrors] = useState<CardErrors>({})
  const [apiOrderId, setApiOrderId] = useState('')
  const idempotencyKey = useRef(crypto.randomUUID())
  const cardForm: CardForm = { number: cardNumber, name: cardName, expiry: cardExpiry, cvv: cardCvv }

  function clearCardError(field: CardField) {
    setCardErrors(current => {
      if (!current[field]) return current
      const next = { ...current }
      delete next[field]
      return next
    })
  }

  // Al salir de un campo con datos se avisa enseguida (un campo vacío se marca recién al confirmar).
  function checkCardField(field: CardField) {
    if (!cardForm[field]) return
    const message = validateCard(cardForm)[field]
    if (message) setCardErrors(current => ({ ...current, [field]: message }))
  }
  const selectedType = event.ticketTypes.find(type => type.id === ticketTypeId)
  const selectedSector = event.sectors?.find(sector => sector.ticketTypeId === ticketTypeId)
  const effectiveQuantity = event.seatingMode === 'numbered' ? seatIds.length : quantity
  const subtotalCents = (selectedType?.priceCents ?? Math.round((selectedType?.price ?? 0) * 100)) * effectiveQuantity
  const selection: CheckoutSelection = { ticketTypeId, quantity: effectiveQuantity, seatIds }

  const seats = useMemo(() => event.seats?.filter(seat => seat.ticketTypeId === ticketTypeId) ?? [], [event.seats, ticketTypeId])
  const heldSeatIds = useMemo(() => new Set(activeHolds(state, event.id).filter(item => item.userId !== currentUser.id).flatMap(item => item.items.map(held => held.seatId).filter(Boolean))), [state.holds, event.id, currentUser.id])
  const seatState = (seat: Seat) => seatIds.includes(seat.id) ? 'selected' as const : seat.status === 'sold' ? 'sold' as const : heldSeatIds.has(seat.id) ? 'hold' as const : 'available' as const

  useEffect(() => {
    if (!hold) return
    const tick = () => {
      const remaining = Math.max(0, Math.ceil((new Date(hold.expiresAt).getTime() - Date.now()) / 1000))
      setTimeLeft(remaining)
      if (remaining === 0) {
        dispatch({ type: 'RELEASE_HOLD', holdId: hold.id })
        setHold(null)
        setStep('select')
        setError('La reserva temporal venció. Vuelve a seleccionar tus entradas.')
        notify('La reserva temporal venció y el inventario fue liberado.', 'error')
      }
    }
    tick()
    const timer = window.setInterval(tick, 1000)
    return () => window.clearInterval(timer)
  }, [hold, dispatch, notify])

  function toggleSeat(seatId: string) {
    setSeatIds(current => current.includes(seatId) ? current.filter(id => id !== seatId) : current.length < event.maxTicketsPerUser ? [...current, seatId] : current)
  }

  async function confirmSelection() {
    setError('')
    if (!selectedType || effectiveQuantity < 1) { setError(event.seatingMode === 'numbered' ? 'Selecciona al menos un asiento.' : 'Selecciona un tipo de entrada.'); return }
    if (effectiveQuantity > event.maxTicketsPerUser || effectiveQuantity > effectiveAvailability(state, event.id, selectedType.id)) { setError('La cantidad supera la disponibilidad o el límite por usuario.'); return }
    if (event.seatingMode === 'numbered' && seatIds.some(id => {
      const seat = event.seats?.find(item => item.id === id)
      return !seat || isSeatUnavailable(state, event, seat, currentUser.id)
    })) { setError('Uno de los asientos dejó de estar disponible. Actualiza tu selección.'); return }
    try {
      const apiOrder = await createOrder(event.id, selectedType.id, effectiveQuantity, idempotencyKey.current)
      setApiOrderId(apiOrder.id)
      const apiHold = apiOrder.holds?.[0]
      const nextHold: Hold = {
        id: apiHold?.holdId ?? apiOrder.id,
        userId: currentUser.id,
        eventId: event.id,
        items: [{ ticketTypeId: selectedType.id }],
        createdAt: apiOrder.createdAt,
        expiresAt: apiHold?.expiresAt ?? new Date(Date.now() + 5 * 60 * 1000).toISOString(),
        status: 'active',
      }
      dispatch({ type: 'CREATE_HOLD', hold: nextHold })
      setHold(nextHold)
      setStep('payment')
      notify('Reserva creada en el backend. Completa el pago.', 'info')
    } catch (caught) {
      const message = caught instanceof ApiProblemError ? caught.detail ?? caught.message : 'No se pudo crear la orden'
      setError(message)
      notify(message, 'error')
    }
  }

  function cancelCheckout() {
    if (hold) dispatch({ type: 'RELEASE_HOLD', holdId: hold.id })
    onCancel()
  }

  async function pay(eventSubmit: React.FormEvent<HTMLFormElement>) {
    eventSubmit.preventDefault()
    if (!hold || !selectedType || !apiOrderId) return
    setError('')
    if (payMethod === 'card') {
      const errors = validateCard(cardForm)
      setCardErrors(errors)
      if (Object.keys(errors).length > 0) {
        setError('Revisá los datos de la tarjeta marcados abajo.')
        return
      }
    }
    setStep('processing')
    try {
      if (payMethod === 'mercado-pago') {
        const pref = await createMercadoPagoPreference(apiOrderId, window.location.origin)
        // El backend decide sandbox o producción según las credenciales (antes siempre sandbox).
        window.location.assign(pref.checkoutUrl || pref.initPoint)
        return
      }
      const paid = await payOrder(apiOrderId, onlyDigits(cardNumber), cardExpiry)
      const paidTotalCents = Math.round(Number(paid.total) * 100)
      const tickets = (paid.tickets ?? []) as Array<{ id: string; code: string; eventId: string; ticketType: string | null; status: string; createdAt: string }>
      const localTickets: Ticket[] = tickets.map(ticket => ({
        id: ticket.id,
        orderId: apiOrderId,
        eventId: ticket.eventId,
        userId: currentUser.id,
        ticketTypeId: selectedType.id,
        ticketTypeName: selectedType.name,
        qrCode: ticket.code,
        // Código de puerta (EVT-…): es lo que se imprime y lo que codifica el QR de la confirmación.
        code: ticket.code,
        status: 'activo',
        eventTitle: event.title,
        eventDate: event.date,
        venueName: event.venueName,
        address: event.address,
        holderName: currentUser.name,
      }))
      const order: Order = {
        id: apiOrderId,
        userId: currentUser.id,
        eventId: event.id,
        ticketTypeId: selectedType.id,
        ticketTypeName: selectedType.name,
        quantity: effectiveQuantity,
        unitPrice: selectedType.priceCents ? selectedType.priceCents / 100 : selectedType.price,
        serviceFee: 0,
        total: paidTotalCents / 100,
        unitPriceCents: selectedType.priceCents ?? Math.round(selectedType.price * 100),
        subtotalCents,
        // El backend no cobra cargo de servicio: se muestra exactamente lo cobrado.
        serviceFeeCents: 0,
        totalCents: paidTotalCents,
        status: 'confirmado',
        purchasedAt: new Date().toISOString(),
        holdId: hold.id,
        tickets: localTickets,
      }
      const payment: PaymentAttempt = { id: `pay-${crypto.randomUUID()}`, orderId: apiOrderId, idempotencyKey: idempotencyKey.current, result: 'approved', createdAt: new Date().toISOString() }
      dispatch({ type: 'COMPLETE_PURCHASE', order, payment })
      notify('Compra confirmada. Tus entradas ya están disponibles.', 'success')
      onComplete(apiOrderId)
    } catch (caught) {
      const problem = caught instanceof ApiProblemError ? caught : null
      // 503/504: la API deja la orden pendiente con su reserva, así que se puede reintentar el pago.
      // Cualquier otro error (402 rechazo, 409 cambio de estado) cancela la orden: hay que reservar
      // de nuevo con otra Idempotency-Key; si no, el reintento no llamaba a la API y quedaba trabado.
      const orderStillPending = problem?.status === 503 || problem?.status === 504
      if (orderStillPending) {
        setStep('payment')
      } else {
        const payment: PaymentAttempt = { id: `pay-${crypto.randomUUID()}`, orderId: apiOrderId, idempotencyKey: idempotencyKey.current, result: 'declined', createdAt: new Date().toISOString() }
        dispatch({ type: 'RECORD_PAYMENT_FAILURE', holdId: hold.id, payment, actorLabel: currentUser.name })
        setHold(null)
        setApiOrderId('')
        idempotencyKey.current = crypto.randomUUID()
        setStep('select')
      }
      // El motivo viene de la API (Problem Details, sin XML ni datos internos): fondos insuficientes, tarjeta vencida, etc.
      const message = problem?.status === 402
        ? `El pago fue rechazado por el proveedor${problem.detail ? `: ${problem.detail}` : '.'}`
        : problem?.status === 409
          ? 'La orden ya fue procesada o cambió su estado.'
          : problem?.status === 504
            ? `Timeout del proveedor. La orden quedó pendiente.${problem.retryAfter ? ` Reintenta después de ${problem.retryAfter} segundos.` : ''}`
            : problem?.detail ?? 'No se pudo procesar el pago.'
      const nextStepHint = orderStillPending ? '' : ' Volvé a reservar para intentar de nuevo.'
      const fullMessage = `${message}${nextStepHint}`
      setError(fullMessage)
      notify(fullMessage, 'error')
    }
  }

  const minutes = String(Math.floor(timeLeft / 60)).padStart(2, '0')
  const seconds = String(timeLeft % 60).padStart(2, '0')

  return <main className="page-shell checkout-page">
    <Breadcrumb items={[{ label: t('home'), onClick: onHome }, { label: event.title, onClick: cancelCheckout }, { label: t('checkout') }]} />
    <div className="page-heading"><h1>{t('checkout')}</h1><p>{t('checkoutBody')}</p></div>
    {error && <div className="form-error" role="alert">{error}</div>}
    {step === 'processing' ? <section className="processing-state" aria-live="polite"><div className="processing-mark" aria-hidden="true" /><h2>{t('processing')}</h2><p>{t('processingBody')}</p></section> :
      <div className="checkout-layout">
        <div className="checkout-steps">
          <section className={`checkout-step${step === 'select' ? ' is-active' : ' is-complete'}`}>
            <header><span>{step === 'select' ? '1' : '✓'}</span><div><h2>{t('selectTickets')}</h2><p>{t('typeQuantitySeat')}</p></div></header>
            {step === 'select' && <div className="checkout-step__body">
              <fieldset className="ticket-choice"><legend>{t('ticketType')}</legend>{event.ticketTypes.map(type => {
                const available = effectiveAvailability(state, event.id, type.id)
                return <label key={type.id} className={ticketTypeId === type.id ? 'is-selected' : ''}><input type="radio" name="ticketType" value={type.id} checked={ticketTypeId === type.id} disabled={available === 0} onChange={() => { setTicketTypeId(type.id); setSeatIds([]); setQuantity(1) }} /><span><b>{type.name}</b><small>{available} {t('available')}</small></span><strong>{type.price === 0 ? t('free') : formatMoney(type.priceCents ?? type.price * 100, locale)}</strong></label>
              })}</fieldset>
              {selectedType && event.seatingMode !== 'numbered' && <div className="quantity-control"><span>Cantidad</span><button type="button" onClick={() => setQuantity(value => Math.max(1, value - 1))} aria-label="Quitar una entrada">−</button><output>{quantity}</output><button type="button" onClick={() => setQuantity(value => Math.min(event.maxTicketsPerUser, effectiveAvailability(state, event.id, selectedType.id), value + 1))} aria-label="Añadir una entrada">+</button><small>Máx. {event.maxTicketsPerUser}</small></div>}
              {selectedType && event.seatingMode === 'numbered' && selectedSector && <section className="seat-picker"><div className="seat-picker__heading"><div><h3>{selectedSector.name}</h3><p>Escenario</p></div><StatusBadge tone="info">{seatIds.length} seleccionados</StatusBadge></div><div className="seat-legend"><span><i className="available" />Disponible</span><span><i className="selected" />Seleccionado</span><span><i className="hold" />HOLD</span><span><i className="sold" />Vendido</span></div><div className="seat-map" aria-label={`Asientos de ${selectedSector.name}`}>{selectedSector.rows.map(row => <div className="seat-row" key={row}><b>{row}</b>{seats.filter(seat => seat.row === row).map(seat => <SeatButton key={seat.id} seat={seat} status={seatState(seat)} onToggle={() => toggleSeat(seat.id)} />)}</div>)}</div><details className="seat-text-list"><summary>Alternativa textual de asientos</summary><ul>{seats.map(seat => <li key={seat.id}>Fila {seat.row}, asiento {seat.number}: {seatState(seat) === 'hold' ? 'en HOLD' : seatState(seat) === 'sold' ? 'vendido' : seatState(seat) === 'selected' ? 'seleccionado' : 'disponible'}</li>)}</ul></details></section>}
              <button className="button button--secondary" type="button" onClick={confirmSelection}>Reservar y continuar</button>
            </div>}
          </section>
          <section className={`checkout-step${step === 'payment' ? ' is-active' : ''}`} aria-disabled={step !== 'payment'}>
            <header><span>2</span><div><h2>{t('paymentMethod')}</h2><p>{t('paymentData')}</p></div></header>
            {step === 'payment' && <form className="checkout-step__body payment-form" onSubmit={pay}>
              <fieldset className="payment-methods"><legend>{t('paymentMethod')}</legend>{[['card', t('card')], ['paypal', t('paypal')], ['mercado-pago', t('mercadoPago')]].map(([value, label]) => <label key={value}><input type="radio" name="payment" value={value} checked={payMethod === value} onChange={() => setPayMethod(value)} />{label}</label>)}</fieldset>
              {payMethod === 'card' && <>
                <label>{t('cardNumber')}<input required inputMode="numeric" autoComplete="cc-number" placeholder="4242 4242 4242 4242" maxLength={23} value={cardNumber} onChange={event => { setCardNumber(formatCardNumber(event.target.value)); clearCardError('number') }} onBlur={() => checkCardField('number')} aria-invalid={Boolean(cardErrors.number)} aria-describedby={cardErrors.number ? 'card-number-error' : undefined} />{cardErrors.number && <small id="card-number-error" className="field-error">{cardErrors.number}</small>}</label>
                <label>{t('cardName')}<input required autoComplete="cc-name" placeholder="NOMBRE APELLIDO" maxLength={60} value={cardName} onChange={event => { setCardName(event.target.value.toUpperCase()); clearCardError('name') }} onBlur={() => checkCardField('name')} aria-invalid={Boolean(cardErrors.name)} aria-describedby={cardErrors.name ? 'card-name-error' : undefined} />{cardErrors.name && <small id="card-name-error" className="field-error">{cardErrors.name}</small>}</label>
                <div className="field-row">
                  <label>{t('expiration')}<input required inputMode="numeric" placeholder="MM/AA" autoComplete="cc-exp" maxLength={5} value={cardExpiry} onChange={event => { setCardExpiry(formatExpiryInput(event.target.value, cardExpiry)); clearCardError('expiry') }} onBlur={() => checkCardField('expiry')} aria-invalid={Boolean(cardErrors.expiry)} aria-describedby={cardErrors.expiry ? 'card-expiry-error' : undefined} />{cardErrors.expiry && <small id="card-expiry-error" className="field-error">{cardErrors.expiry}</small>}</label>
                  <label>CVV<input required inputMode="numeric" placeholder="123" autoComplete="cc-csc" maxLength={4} value={cardCvv} onChange={event => { setCardCvv(formatCvv(event.target.value, cardNumber)); clearCardError('cvv') }} onBlur={() => checkCardField('cvv')} aria-invalid={Boolean(cardErrors.cvv)} aria-describedby={cardErrors.cvv ? 'card-cvv-error' : undefined} />{cardErrors.cvv && <small id="card-cvv-error" className="field-error">{cardErrors.cvv}</small>}</label>
                </div>
              </>}
              {payMethod === 'mercado-pago' && <p className="field-hint">Serás redirigido al entorno seguro de Mercado Pago (Checkout Pro) para completar tu pago.</p>}
              <button className="button button--primary button--block" type="submit">{payMethod === 'mercado-pago' ? 'Pagar con Mercado Pago' : t('confirmPurchase')} · {formatMoney(subtotalCents, locale)}</button>
            </form>}
          </section>
        </div>
        <aside className="order-summary">
          {hold && <div className={`hold-timer${timeLeft < 60 ? ' is-urgent' : ''}`} role="timer" aria-live="polite"><span>{timeLeft < 60 ? 'La reserva vence pronto' : 'Reserva temporal activa'}</span><b>{minutes}:{seconds}</b></div>}
          <div className="order-summary__box"><h2>{t('orderSummary')}</h2><strong>{event.title}</strong><span>{new Date(event.date).toLocaleString(locale, { dateStyle: 'medium', timeStyle: 'short' })}</span>{selectedType && <dl><div><dt>{selectedType.name} × {effectiveQuantity}</dt><dd>{formatMoney(subtotalCents, locale)}</dd></div>{seatIds.length > 0 && <div><dt>{t('seats')}</dt><dd>{seatIds.map(id => { const seat = event.seats?.find(item => item.id === id); return seat ? `${seat.row}${seat.number}` : '' }).join(', ')}</dd></div>}<div className="total"><dt>{t('total')}</dt><dd>{formatMoney(subtotalCents, locale)}</dd></div></dl>}</div>
          <button className="button button--ghost button--block" type="button" onClick={cancelCheckout}>{t('cancelBack')}</button>
        </aside>
      </div>}
  </main>
}
