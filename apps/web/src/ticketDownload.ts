import { ticketDisplayCode } from './types'
import type { Ticket } from './types'
import { drawQr } from './qr'

export function downloadTicketPng(ticket: Ticket) {
  const canvas = document.createElement('canvas')
  canvas.width = 1200
  canvas.height = 680
  const context = canvas.getContext('2d')
  if (!context) throw new Error('El navegador no puede generar la imagen del ticket.')

  context.fillStyle = '#F5F3EE'
  context.fillRect(0, 0, canvas.width, canvas.height)
  context.fillStyle = '#1B2A4A'
  context.fillRect(0, 0, canvas.width, 120)
  context.fillStyle = '#F5F3EE'
  context.font = '700 44px Georgia, serif'
  context.fillText('EventHub', 64, 76)
  context.fillStyle = '#E86A2C'
  context.font = '600 18px monospace'
  context.fillText('ENTRADA DIGITAL', 300, 72)

  context.fillStyle = '#1B2A4A'
  context.font = '700 42px Georgia, serif'
  context.fillText(ticket.eventTitle.slice(0, 45), 64, 200)
  context.fillStyle = '#1A1A1A'
  context.font = '500 24px Arial, sans-serif'
  const details = [
    new Date(ticket.eventDate).toLocaleString('es-AR', { dateStyle: 'long', timeStyle: 'short' }),
    `${ticket.venueName} · ${ticket.address}`,
    `${ticket.ticketTypeName}${ticket.seatLabel ? ` · ${ticket.seatLabel}` : ''}`,
    `Titular: ${ticket.holderName}`,
  ]
  details.forEach((line, index) => context.fillText(line.slice(0, 78), 64, 270 + index * 52))

  // QR real con el mismo código impreso debajo: el staff lo escanea o sube esta imagen en la puerta.
  drawQr(context, ticketDisplayCode(ticket), 870, 205, 240)
  context.fillStyle = '#1B2A4A'
  context.font = '600 18px monospace'
  context.textAlign = 'center'
  context.fillText(ticketDisplayCode(ticket), 990, 480)
  context.textAlign = 'left'
  context.strokeStyle = '#D8D5CE'
  context.beginPath()
  context.moveTo(64, 535)
  context.lineTo(1136, 535)
  context.stroke()
  context.fillStyle = '#6B6B6B'
  context.font = '18px Arial, sans-serif'
  context.fillText('Presenta este código en el acceso. No contiene datos de pago.', 64, 590)

  const link = document.createElement('a')
  link.download = `EventHub-${ticketDisplayCode(ticket)}.png`
  link.href = canvas.toDataURL('image/png')
  link.click()
}
