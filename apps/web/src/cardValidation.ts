/**
 * Validación y formato de los datos de tarjeta del checkout.
 * La API vuelve a validar número (Luhn) y vencimiento: esto es para avisar antes y en el campo correcto.
 */

export type CardForm = { number: string; name: string; expiry: string; cvv: string }
export type CardField = keyof CardForm
export type CardErrors = Partial<Record<CardField, string>>

export const onlyDigits = (value: string) => value.replace(/\D/g, '')

/** Dígito verificador de Luhn: detecta números mal tipeados (un dígito cambiado o dos invertidos). */
export function passesLuhn(digits: string): boolean {
  let sum = 0
  let double = false
  for (let i = digits.length - 1; i >= 0; i -= 1) {
    let digit = Number(digits[i])
    if (double) {
      digit *= 2
      if (digit > 9) digit -= 9
    }
    sum += digit
    double = !double
  }
  return digits.length > 0 && sum % 10 === 0
}

/** American Express (34/37) usa CVV de 4 dígitos; el resto, de 3. */
export const isAmex = (digits: string) => /^3[47]/.test(digits)

/** "4242424242424242" → "4242 4242 4242 4242" (máximo 19 dígitos). */
export function formatCardNumber(raw: string): string {
  return onlyDigits(raw).slice(0, 19).replace(/(\d{4})(?=\d)/g, '$1 ')
}

/**
 * Pone la barra sola: "1223" → "12/23". Con un primer dígito de 2 a 9 completa el mes ("4" → "04/").
 * Si la persona está borrando, no vuelve a agregar la barra para que pueda corregir el mes.
 */
export function formatExpiryInput(raw: string, previous = ''): string {
  let digits = onlyDigits(raw).slice(0, 4)
  if (digits.length === 1 && Number(digits) > 1) digits = `0${digits}`
  const deleting = raw.length < previous.length
  if (digits.length > 2) return `${digits.slice(0, 2)}/${digits.slice(2)}`
  if (digits.length === 2 && !deleting) return `${digits}/`
  return digits
}

export function formatCvv(raw: string, cardNumber: string): string {
  return onlyDigits(raw).slice(0, isAmex(onlyDigits(cardNumber)) ? 4 : 3)
}

export function validateCardNumber(value: string): string | undefined {
  const digits = onlyDigits(value)
  if (!digits) return 'Ingresá el número de la tarjeta.'
  if (digits.length < 13 || digits.length > 19) return 'El número debe tener entre 13 y 19 dígitos.'
  if (!passesLuhn(digits)) return 'El número de tarjeta no es válido. Revisá que esté bien escrito.'
  return undefined
}

export function validateCardName(value: string): string | undefined {
  const name = value.trim().replace(/\s+/g, ' ')
  if (!name) return 'Ingresá el nombre como figura en la tarjeta.'
  if (!/^[\p{L}][\p{L}' .-]*$/u.test(name)) return 'El nombre solo puede tener letras y espacios.'
  if (name.split(' ').filter(part => /\p{L}/u.test(part)).length < 2) return 'Ingresá nombre y apellido como figuran en la tarjeta.'
  if (name.length > 60) return 'El nombre es demasiado largo.'
  return undefined
}

/** MM/AA, mes 01-12, no vencida (vale hasta el último día del mes) y como mucho 20 años adelante. */
export function validateExpiry(value: string, now = new Date()): string | undefined {
  if (!value) return 'Ingresá el vencimiento.'
  const match = /^(\d{2})\/(\d{2})$/.exec(value)
  if (!match) return 'Usá el formato MM/AA.'
  const month = Number(match[1])
  if (month < 1 || month > 12) return 'El mes tiene que estar entre 01 y 12.'
  const current = now.getFullYear() * 12 + now.getMonth()
  const expiry = (2000 + Number(match[2])) * 12 + (month - 1)
  if (expiry < current) return 'La tarjeta está vencida.'
  if (expiry > current + 20 * 12) return 'El vencimiento no es válido.'
  return undefined
}

export function validateCvv(value: string, cardNumber: string): string | undefined {
  const expected = isAmex(onlyDigits(cardNumber)) ? 4 : 3
  if (!value) return 'Ingresá el código de seguridad.'
  if (!new RegExp(`^\\d{${expected}}$`).test(value)) return `El código de seguridad tiene ${expected} dígitos.`
  return undefined
}

export function validateCard(form: CardForm, now = new Date()): CardErrors {
  const errors: CardErrors = {
    number: validateCardNumber(form.number),
    name: validateCardName(form.name),
    expiry: validateExpiry(form.expiry, now),
    cvv: validateCvv(form.cvv, form.number),
  }
  return Object.fromEntries(Object.entries(errors).filter(([, message]) => message)) as CardErrors
}
