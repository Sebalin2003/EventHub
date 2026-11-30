import { useMemo } from 'react'
import { qrMatrix } from '../../qr'

/**
 * QR real y legible con cualquier lector: codifica el código de la entrada (el mismo que se imprime debajo).
 * Se dibuja como SVG con margen blanco de 4 módulos.
 */
export default function QRCode({ value, size = 160 }: { value: string; size?: number }) {
  const matrix = useMemo(() => qrMatrix(value), [value])
  const total = matrix.size + 8
  const path = useMemo(() => {
    let d = ''
    for (let row = 0; row < matrix.size; row += 1) {
      for (let column = 0; column < matrix.size; column += 1) {
        if (matrix.isDark(row, column)) d += `M${column + 4} ${row + 4}h1v1h-1z`
      }
    }
    return d
  }, [matrix])

  return (
    <svg width={size} height={size} viewBox={`0 0 ${total} ${total}`} role="img" aria-label={`Código QR de la entrada ${value}`} shapeRendering="crispEdges" style={{ display: 'block' }}>
      <rect width={total} height={total} fill="#fff" />
      <path d={path} fill="#1B2A4A" />
    </svg>
  )
}
