import type { Event, Order, OrderStatus, Ticket } from '../types'
import { apiUrl } from './client'

/**
 * Ventas, pagos y listas de ingreso leídas de la API (base real).
 * Los paneles de organizador, staff y admin las usan para ver compras hechas desde cualquier dispositivo.
 */

export type BackofficeOrder = {
  id: string
  status: 'pending' | 'processing' | 'paid' | 'cancelled' | 'refunded'
  total: number
  paymentMethod: 'card' | 'mercadopago' | null
  mpPaymentId: string | null
  createdAt: string
  updatedAt: string
  buyer: { id: string; name: string; email: string | null }
  event: { id: string; legacyId: string | null; title: string } | null
  items: Array<{ eventId: string; ticketTypeId: string | null; ticketType: string; quantity: number; unitPrice: number; subtotal: number }>
  tickets: Array<{ id: string; code: string; eventId: string; ticketType: string | null; status: string; scannedAt: string | null }>
}

export type EventAttendee = {
  ticketId: string
  code: string
  orderId: string
  ticketType: string | null
  status: string
  scannedAt: string | null
  purchasedAt: string
  holderName: string
}

export type EventAttendeeList = {
  eventId: string
  title: string
  total: number
  checkedIn: number
  attendees: EventAttendee[]
}

async function getJson<T>(path: string): Promise<T> {
  const token = localStorage.getItem('eventhub-access-token')
  const response = await fetch(apiUrl(path), { headers: token ? { Authorization: `Bearer ${token}` } : {} })
  if (!response.ok) {
    const body = await response.json().catch(() => null) as { detail?: string; message?: string | string[] } | null
    const detail = body?.detail ?? (Array.isArray(body?.message) ? body.message.join(', ') : body?.message)
    throw new Error(detail ?? `La API respondió con estado ${response.status}`)
  }
  return response.json() as Promise<T>
}

/** Tope de órdenes que devuelve la API por consulta (las más recientes); igual a BACKOFFICE_ORDERS_LIMIT del backend. */
export const BACKOFFICE_LIMIT = 500

export function fetchBackofficeOrders(eventId?: string) {
  const query = eventId ? `?eventId=${encodeURIComponent(eventId)}` : ''
  return getJson<BackofficeOrder[]>(`/api/backoffice/orders${query}`)
}

export function fetchEventAttendees(eventId: string) {
  return getJson<EventAttendeeList>(`/api/check-in/events/${encodeURIComponent(eventId)}/attendees`)
}

const ORDER_STATUS: Record<BackofficeOrder['status'], OrderStatus> = {
  paid: 'confirmado',
  pending: 'pendiente',
  processing: 'pendiente',
  cancelled: 'cancelado',
  refunded: 'reembolsado',
}

/** Estado de una entrada de la API en el vocabulario de la web. */
export function ticketStatusLabel(status: string): Ticket['status'] {
  if (status === 'USED' || status === 'SCANNED') return 'usado'
  if (status === 'CANCELLED') return 'cancelado'
  return 'activo'
}

/** La web identifica los eventos del seed por su legacyId (e1, e15...) y los nuevos por UUID. */
export function webEventFor(order: BackofficeOrder, events: Event[]): Event | undefined {
  const apiEvent = order.event
  if (!apiEvent) return undefined
  return events.find(event => event.apiId === apiEvent.id || event.id === apiEvent.id || (apiEvent.legacyId !== null && event.id === apiEvent.legacyId))
}

export function mapBackofficeOrder(order: BackofficeOrder, events: Event[]): Order {
  const event = webEventFor(order, events)
  const eventId = event?.id ?? order.event?.legacyId ?? order.event?.id ?? order.items[0]?.eventId ?? ''
  const first = order.items[0]
  const quantity = order.items.reduce((sum, item) => sum + item.quantity, 0)
  const totalCents = Math.round(order.total * 100)
  const unitPrice = first ? first.unitPrice : 0
  return {
    id: order.id,
    userId: order.buyer.id,
    eventId,
    ticketTypeId: first?.ticketTypeId ?? '',
    ticketTypeName: first?.ticketType ?? '—',
    quantity,
    unitPrice,
    serviceFee: 0,
    total: order.total,
    unitPriceCents: Math.round(unitPrice * 100),
    subtotalCents: totalCents,
    serviceFeeCents: 0,
    totalCents,
    status: ORDER_STATUS[order.status] ?? 'pendiente',
    purchasedAt: order.createdAt,
    buyerName: order.buyer.name,
    buyerEmail: order.buyer.email,
    paymentMethod: order.paymentMethod,
    mpPaymentId: order.mpPaymentId,
    tickets: order.tickets.map(ticket => ({
      id: ticket.id,
      orderId: order.id,
      eventId,
      userId: order.buyer.id,
      ticketTypeId: first?.ticketTypeId ?? '',
      ticketTypeName: ticket.ticketType ?? first?.ticketType ?? '—',
      qrCode: ticket.code,
      code: ticket.code,
      status: ticketStatusLabel(ticket.status),
      usedAt: ticket.scannedAt ?? undefined,
      eventTitle: event?.title ?? order.event?.title ?? '—',
      eventDate: event?.date ?? '',
      venueName: event?.venueName ?? '',
      address: event?.address ?? '',
      holderName: order.buyer.name,
    })),
  }
}

export const PAYMENT_METHOD_LABEL: Record<string, string> = {
  card: 'Tarjeta',
  mercadopago: 'Mercado Pago',
}
