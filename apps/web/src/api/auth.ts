import type { UserProfile, UserRole } from '../types'
import { seedUsers } from '../data/seed'
import { apiUrl } from './client'

type ApiUser = {
  id: string
  email: string
  firstName: string
  lastName: string
  role: 'admin' | 'organizer' | 'staff' | 'attendee'
  createdAt: string
}

type LoginResponse = { accessToken: string; user: ApiUser }

const roleMap: Record<ApiUser['role'], UserRole> = {
  admin: 'ADMIN',
  organizer: 'ORGANIZADOR',
  staff: 'STAFF',
  attendee: 'ASISTENTE',
}

// Los usuarios del seed conservan su id local (u1, u3...) para no perder los datos demo asociados.
function mapUser(user: ApiUser): UserProfile {
  const id = seedUsers.find(seed => seed.email === user.email)?.id ?? user.id
  return {
    id,
    name: `${user.firstName} ${user.lastName}`,
    email: user.email,
    role: roleMap[user.role],
    joinedAt: user.createdAt,
    active: true,
  }
}

export async function login(email: string, password: string): Promise<UserProfile> {
  const response = await fetch(apiUrl('/api/auth/login'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password }),
  })
  if (!response.ok) throw new Error('Credenciales inválidas')
  const data = await response.json() as LoginResponse
  localStorage.setItem('eventhub-access-token', data.accessToken)
  return mapUser(data.user)
}

export type RegisterData = { firstName: string; lastName: string; email: string; password: string; confirmPassword: string }
export type RegisterField = 'firstName' | 'lastName' | 'email' | 'password' | 'confirmPassword'
export type RegisterFieldError = 'requiredField' | 'invalidEmail' | 'passwordTooShort' | 'passwordsDontMatch'

// La API exige 6 caracteres; la web pide 8 (mínimo recomendado por OWASP ASVS).
export const MIN_PASSWORD_LENGTH = 8
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

/** Valida el formulario antes de enviarlo. Devuelve el error de cada campo inválido. */
export function validateRegistration(data: RegisterData): Partial<Record<RegisterField, RegisterFieldError>> {
  const errors: Partial<Record<RegisterField, RegisterFieldError>> = {}
  if (!data.firstName.trim()) errors.firstName = 'requiredField'
  if (!data.lastName.trim()) errors.lastName = 'requiredField'
  if (!data.email.trim()) errors.email = 'requiredField'
  else if (!EMAIL.test(data.email.trim())) errors.email = 'invalidEmail'
  if (!data.password) errors.password = 'requiredField'
  else if (data.password.length < MIN_PASSWORD_LENGTH) errors.password = 'passwordTooShort'
  if (!data.confirmPassword) errors.confirmPassword = 'requiredField'
  else if (data.confirmPassword !== data.password) errors.confirmPassword = 'passwordsDontMatch'
  return errors
}

export type RegisterErrorCode = 'EMAIL_TAKEN' | 'INVALID' | 'UNAVAILABLE' | 'CREATED_LOGIN_FAILED'

export class RegisterError extends Error {
  constructor(readonly code: RegisterErrorCode) {
    super(code)
    this.name = 'RegisterError'
  }
}

/**
 * Crea una cuenta de asistente (POST /auth/register) e inicia sesión con las mismas credenciales,
 * porque la API no devuelve token al registrar. El rol lo asigna el servidor: no se envía.
 */
export async function register(data: RegisterData): Promise<UserProfile> {
  const email = data.email.trim().toLowerCase()
  let response: Response
  try {
    response = await fetch(apiUrl('/api/auth/register'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ firstName: data.firstName.trim(), lastName: data.lastName.trim(), email, password: data.password }),
    })
  } catch {
    throw new RegisterError('UNAVAILABLE')
  }
  if (response.status === 409) throw new RegisterError('EMAIL_TAKEN')
  if (response.status === 400) throw new RegisterError('INVALID')
  if (!response.ok) throw new RegisterError('UNAVAILABLE')

  try {
    return await login(email, data.password)
  } catch {
    throw new RegisterError('CREATED_LOGIN_FAILED')
  }
}

// Perfiles de la pestaña "Demostración": usan las credenciales del seed del backend (contraseña "password")
// para obtener un JWT real. Si la API no está disponible se sigue en modo demo local.
export async function loginDemo(user: UserProfile): Promise<UserProfile> {
  try {
    return await login(user.email, 'password')
  } catch {
    localStorage.removeItem('eventhub-access-token')
    return user
  }
}
