import QRCodeLib from 'qrcode'
import jsQR from 'jsqr'

/**
 * QR real de las entradas: codifica el código que valida la puerta (EVT-… en la API, TKT-… en la demo).
 * Antes se dibujaban cuadraditos pseudoaleatorios que ningún lector podía leer.
 */

export type QrMatrix = { size: number; isDark: (row: number, column: number) => boolean }

export function qrMatrix(value: string): QrMatrix {
  const { modules } = QRCodeLib.create(value, { errorCorrectionLevel: 'M' })
  return { size: modules.size, isDark: (row, column) => Boolean(modules.get(row, column)) }
}

/** Lee un QR de una imagen RGBA (cuadro de la cámara o imagen subida). Devuelve el texto o null. */
export function decodeQr(image: { data: Uint8ClampedArray; width: number; height: number }): string | null {
  const result = jsQR(image.data, image.width, image.height, { inversionAttempts: 'attemptBoth' })
  return result?.data ?? null
}

/**
 * Normaliza lo leído a un código de entrada. Acepta el código directo (EVT-…, TKT-…) y el formato
 * de las entradas demo antiguas ("EVENTHUB::TKT-001::2026"). Cualquier otra cosa devuelve null.
 */
export function normalizeScannedCode(text: string | null | undefined): string | null {
  const value = (text ?? '').trim()
  if (!value) return null
  const legacy = /^EVENTHUB::([A-Z0-9-]{3,64})::\d{4}$/i.exec(value)
  if (legacy) return legacy[1].toUpperCase()
  if (/^(EVT|TKT)-[A-Z0-9-]{3,64}$/i.test(value)) return value.toUpperCase()
  return null
}

/** Dibuja el QR en un canvas con margen blanco de 4 módulos (zona de silencio que piden los lectores). */
export function drawQr(context: CanvasRenderingContext2D, value: string, x: number, y: number, size: number, color = '#1A1A1A') {
  const matrix = qrMatrix(value)
  const total = matrix.size + 8
  const cell = size / total
  context.fillStyle = '#fff'
  context.fillRect(x, y, size, size)
  context.fillStyle = color
  for (let row = 0; row < matrix.size; row += 1) {
    for (let column = 0; column < matrix.size; column += 1) {
      if (matrix.isDark(row, column)) {
        context.fillRect(x + (column + 4) * cell, y + (row + 4) * cell, Math.ceil(cell), Math.ceil(cell))
      }
    }
  }
}
