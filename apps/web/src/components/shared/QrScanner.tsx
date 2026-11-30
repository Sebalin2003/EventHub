import { useEffect, useRef, useState } from 'react'
import { decodeQr, normalizeScannedCode } from '../../qr'

type Props = {
  /** Se llama una sola vez con el código leído (EVT-… / TKT-…); el panel se cierra solo. */
  onDetected: (code: string) => void
  onClose: () => void
}

type CameraState = 'starting' | 'scanning' | 'unavailable'

/** Lado máximo con el que se analiza cada cuadro: suficiente para leer un QR y liviano en celulares. */
const MAX_SCAN_SIDE = 720

function readFrame(source: CanvasImageSource, width: number, height: number, canvas: HTMLCanvasElement) {
  const scale = Math.min(1, MAX_SCAN_SIDE / Math.max(width, height))
  canvas.width = Math.max(1, Math.round(width * scale))
  canvas.height = Math.max(1, Math.round(height * scale))
  const context = canvas.getContext('2d', { willReadFrequently: true })
  if (!context) return null
  context.drawImage(source, 0, 0, canvas.width, canvas.height)
  return decodeQr(context.getImageData(0, 0, canvas.width, canvas.height))
}

/**
 * Lector de QR para la puerta: usa la cámara (trasera en celulares) o una imagen subida
 * (captura de pantalla o el PNG de la entrada). Solo lee el código: la validación la hace la API.
 */
export default function QrScanner({ onDetected, onClose }: Props) {
  const videoRef = useRef<HTMLVideoElement>(null)
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const closeRef = useRef<HTMLButtonElement>(null)
  const doneRef = useRef(false)
  // La cámara arranca una sola vez: los callbacks se leen de refs para usar siempre la versión actual.
  const onDetectedRef = useRef(onDetected)
  const onCloseRef = useRef(onClose)
  onDetectedRef.current = onDetected
  onCloseRef.current = onClose
  const [camera, setCamera] = useState<CameraState>('starting')
  const [message, setMessage] = useState('Apuntá la cámara al código QR de la entrada.')

  const canvas = () => (canvasRef.current ??= document.createElement('canvas'))

  function finish(text: string | null): boolean {
    const code = normalizeScannedCode(text)
    if (!code || doneRef.current) return false
    doneRef.current = true
    onDetectedRef.current(code)
    onCloseRef.current()
    return true
  }

  useEffect(() => {
    closeRef.current?.focus()
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') onCloseRef.current() }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  useEffect(() => {
    let stream: MediaStream | null = null
    let frame = 0
    let cancelled = false

    async function start() {
      if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) {
        setCamera('unavailable')
        setMessage('La cámara solo funciona en una página segura (HTTPS o localhost). Podés subir una imagen del QR.')
        return
      }
      try {
        stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' }, audio: false })
        if (cancelled) return
        const video = videoRef.current
        if (!video) return
        video.srcObject = stream
        await video.play()
        setCamera('scanning')
        const tick = () => {
          if (cancelled || doneRef.current) return
          if (video.readyState >= video.HAVE_CURRENT_DATA && video.videoWidth > 0) {
            const text = readFrame(video, video.videoWidth, video.videoHeight, canvas())
            if (text && !normalizeScannedCode(text)) setMessage('Se leyó un QR que no es una entrada de EventHub.')
            if (finish(text)) return
          }
          frame = requestAnimationFrame(tick)
        }
        frame = requestAnimationFrame(tick)
      } catch (error) {
        if (cancelled) return
        const name = error instanceof DOMException ? error.name : ''
        setCamera('unavailable')
        setMessage(name === 'NotAllowedError'
          ? 'No hay permiso para usar la cámara. Habilitalo en el navegador o subí una imagen del QR.'
          : 'No se encontró una cámara disponible. Podés subir una imagen del QR.')
      }
    }

    void start()
    return () => {
      cancelled = true
      cancelAnimationFrame(frame)
      stream?.getTracks().forEach(track => track.stop())
    }
  }, [])

  async function handleFile(event: React.ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file) return
    try {
      const bitmap = await createImageBitmap(file)
      const text = readFrame(bitmap, bitmap.width, bitmap.height, canvas())
      bitmap.close()
      if (!finish(text)) {
        setMessage(text ? 'El QR de la imagen no es una entrada de EventHub.' : 'No se encontró un código QR en la imagen.')
      }
    } catch {
      setMessage('No se pudo leer la imagen.')
    }
  }

  return (
    <div className="qr-scanner__backdrop" onClick={event => { if (event.target === event.currentTarget) onClose() }}>
      <div className="qr-scanner" role="dialog" aria-modal="true" aria-labelledby="qr-scanner-title">
        <div className="qr-scanner__header">
          <h2 id="qr-scanner-title">Escanear entrada</h2>
          <button ref={closeRef} type="button" className="qr-scanner__close" onClick={onClose}>Cerrar</button>
        </div>
        <div className="qr-scanner__viewport">
          <video ref={videoRef} muted playsInline aria-label="Vista de la cámara" hidden={camera !== 'scanning'} />
          {camera === 'starting' && <p>Abriendo la cámara…</p>}
          {camera === 'unavailable' && <p>Cámara no disponible</p>}
          {camera === 'scanning' && <span className="qr-scanner__frame" aria-hidden="true" />}
        </div>
        <p className="qr-scanner__message" aria-live="polite">{message}</p>
        <label className="qr-scanner__upload">
          Subir imagen del QR
          <input type="file" accept="image/*" onChange={handleFile} />
        </label>
      </div>
    </div>
  )
}
