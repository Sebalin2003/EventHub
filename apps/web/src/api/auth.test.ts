import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { register, RegisterError, validateRegistration } from './auth'
import type { RegisterData } from './auth'

const valid: RegisterData = {
  firstName: ' Ana ',
  lastName: 'Pérez',
  email: ' Ana@Mail.com ',
  password: 'segura123',
  confirmPassword: 'segura123',
}

const apiUser = { id: 'uuid-1', email: 'ana@mail.com', firstName: 'Ana', lastName: 'Pérez', role: 'attendee', createdAt: '2026-11-29' }
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

describe('validateRegistration', () => {
  it('acepta un formulario completo', () => {
    expect(validateRegistration(valid)).toEqual({})
  })

  it('marca campos vacíos, email inválido, contraseña corta y confirmación distinta', () => {
    expect(validateRegistration({ firstName: ' ', lastName: '', email: 'ana@', password: '1234567', confirmPassword: 'otra' })).toEqual({
      firstName: 'requiredField',
      lastName: 'requiredField',
      email: 'invalidEmail',
      password: 'passwordTooShort',
      confirmPassword: 'passwordsDontMatch',
    })
  })
})

describe('register', () => {
  const store = new Map<string, string>()
  const fetchMock = vi.fn()

  beforeEach(() => {
    store.clear()
    fetchMock.mockReset()
    vi.stubGlobal('fetch', fetchMock)
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => store.set(key, value),
      removeItem: (key: string) => store.delete(key),
    })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('registra solo los campos permitidos y luego inicia sesión con el JWT real', async () => {
    fetchMock
      .mockResolvedValueOnce(json(201, apiUser))
      .mockResolvedValueOnce(json(200, { accessToken: 'jwt-real', user: apiUser }))

    const user = await register(valid)

    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe('/api/auth/register')
    // Nunca se envía el rol ni la confirmación: el servidor asigna "attendee".
    expect(JSON.parse(init.body)).toEqual({ firstName: 'Ana', lastName: 'Pérez', email: 'ana@mail.com', password: 'segura123' })
    expect(fetchMock.mock.calls[1][0]).toBe('/api/auth/login')
    expect(store.get('eventhub-access-token')).toBe('jwt-real')
    expect(user).toMatchObject({ id: 'uuid-1', name: 'Ana Pérez', role: 'ASISTENTE' })
  })

  it.each([
    [409, 'EMAIL_TAKEN'],
    [400, 'INVALID'],
    [500, 'UNAVAILABLE'],
  ])('traduce un %i de la API a %s sin iniciar sesión', async (status, code) => {
    fetchMock.mockResolvedValueOnce(json(status, { status }))

    await expect(register(valid)).rejects.toMatchObject({ code })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(store.has('eventhub-access-token')).toBe(false)
  })

  it('informa si la cuenta se creó pero el login posterior falló', async () => {
    fetchMock.mockResolvedValueOnce(json(201, apiUser)).mockResolvedValueOnce(json(429, { status: 429 }))

    await expect(register(valid)).rejects.toEqual(new RegisterError('CREATED_LOGIN_FAILED'))
  })

  it('informa que no está disponible si la API no responde', async () => {
    fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'))

    await expect(register(valid)).rejects.toMatchObject({ code: 'UNAVAILABLE' })
  })
})
