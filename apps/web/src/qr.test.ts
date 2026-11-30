import { describe, expect, it } from 'vitest'
import { decodeQr, normalizeScannedCode, qrMatrix } from './qr'

/** Rasteriza la matriz como lo haría la pantalla o el PNG: módulos de `scale` px y margen blanco de 4 módulos. */
function rasterize(value: string, scale = 4) {
  const matrix = qrMatrix(value)
  const modules = matrix.size + 8
  const width = modules * scale
  const data = new Uint8ClampedArray(width * width * 4).fill(255)
  for (let y = 0; y < width; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const row = Math.floor(y / scale) - 4
      const column = Math.floor(x / scale) - 4
      const inside = row >= 0 && column >= 0 && row < matrix.size && column < matrix.size
      if (inside && matrix.isDark(row, column)) {
        const offset = (y * width + x) * 4
        data[offset] = 27; data[offset + 1] = 42; data[offset + 2] = 74 // #1B2A4A, el color de la web
      }
    }
  }
  return { data, width, height: width }
}

describe('QR de las entradas', () => {
  it('es un QR real: lo que se dibuja se vuelve a leer con el mismo código', () => {
    for (const code of ['EVT-9136F69C38529B6F', 'TKT-001']) {
      expect(decodeQr(rasterize(code))).toBe(code)
    }
  })

  it('cambia con el código (dos entradas no comparten QR)', () => {
    const a = qrMatrix('EVT-AAAAAAAAAAAAAAAA')
    const b = qrMatrix('EVT-AAAAAAAAAAAAAAAB')
    let different = false
    for (let row = 0; row < a.size && !different; row += 1) {
      for (let column = 0; column < a.size; column += 1) {
        if (a.isDark(row, column) !== b.isDark(row, column)) { different = true; break }
      }
    }
    expect(different).toBe(true)
  })

  it('una imagen sin QR no devuelve nada', () => {
    const blank = { data: new Uint8ClampedArray(80 * 80 * 4).fill(255), width: 80, height: 80 }
    expect(decodeQr(blank)).toBeNull()
  })
})

describe('normalizeScannedCode', () => {
  it('acepta códigos de entrada y los pasa a mayúsculas', () => {
    expect(normalizeScannedCode('EVT-9136F69C38529B6F')).toBe('EVT-9136F69C38529B6F')
    expect(normalizeScannedCode('  evt-9136f69c38529b6f \n')).toBe('EVT-9136F69C38529B6F')
    expect(normalizeScannedCode('TKT-001')).toBe('TKT-001')
  })

  it('acepta el formato de las entradas demo antiguas', () => {
    expect(normalizeScannedCode('EVENTHUB::TKT-001::2026')).toBe('TKT-001')
  })

  it('rechaza QR que no son entradas (links, texto, vacío)', () => {
    expect(normalizeScannedCode('https://example.com/EVT-123')).toBeNull()
    expect(normalizeScannedCode('hola')).toBeNull()
    expect(normalizeScannedCode('')).toBeNull()
    expect(normalizeScannedCode(null)).toBeNull()
  })
})
