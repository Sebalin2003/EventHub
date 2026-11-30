import { describe, expect, it } from 'vitest'
import {
  formatCardNumber,
  formatCvv,
  formatExpiryInput,
  passesLuhn,
  validateCard,
  validateCardName,
  validateCardNumber,
  validateCvv,
  validateExpiry,
} from './cardValidation'

const NOW = new Date(2026, 10, 30) // 30/11/2026

describe('formato del vencimiento', () => {
  it('pone la barra sola: 1223 queda 12/23', () => {
    expect(formatExpiryInput('1223')).toBe('12/23')
    expect(formatExpiryInput('12/30')).toBe('12/30')
  })

  it('agrega la barra al completar el mes mientras se escribe', () => {
    expect(formatExpiryInput('1', '')).toBe('1')
    expect(formatExpiryInput('12', '1')).toBe('12/')
    expect(formatExpiryInput('12/3', '12/')).toBe('12/3')
  })

  it('completa con cero un mes de un dígito mayor a 1', () => {
    expect(formatExpiryInput('4', '')).toBe('04/')
  })

  it('al borrar no vuelve a poner la barra y deja corregir el mes', () => {
    expect(formatExpiryInput('12', '12/')).toBe('12')
    expect(formatExpiryInput('1', '12')).toBe('1')
  })

  it('ignora letras y corta en 4 dígitos', () => {
    expect(formatExpiryInput('1a2b3c4d5')).toBe('12/34')
  })
})

describe('vencimiento', () => {
  it('acepta un vencimiento vigente, incluido el mes en curso', () => {
    expect(validateExpiry('12/30', NOW)).toBeUndefined()
    expect(validateExpiry('11/26', NOW)).toBeUndefined()
  })

  it('rechaza tarjetas vencidas: 12/23 o el mes anterior', () => {
    expect(validateExpiry('12/23', NOW)).toBe('La tarjeta está vencida.')
    expect(validateExpiry('10/26', NOW)).toBe('La tarjeta está vencida.')
  })

  it('rechaza meses inexistentes, formato incompleto y fechas absurdas', () => {
    expect(validateExpiry('13/30', NOW)).toMatch(/mes/)
    expect(validateExpiry('00/30', NOW)).toMatch(/mes/)
    expect(validateExpiry('1223', NOW)).toMatch(/MM\/AA/)
    expect(validateExpiry('12/', NOW)).toMatch(/MM\/AA/)
    expect(validateExpiry('12/99', NOW)).toBe('El vencimiento no es válido.')
  })
})

describe('número de tarjeta', () => {
  it('acepta las tarjetas de prueba documentadas (pasan Luhn)', () => {
    for (const card of ['4242 4242 4242 4242', '4242 4242 4201 4001', '4242 4242 4200 4002', '4242 4242 4208 5001', '4242 4242 4204 9999']) {
      expect(validateCardNumber(card)).toBeUndefined()
    }
  })

  it('rechaza un dígito cambiado, largos inválidos y vacío', () => {
    expect(passesLuhn('4242424242424241')).toBe(false)
    expect(validateCardNumber('4242 4242 4242 4241')).toMatch(/no es válido/)
    expect(validateCardNumber('4242 4242 42')).toMatch(/entre 13 y 19/)
    expect(validateCardNumber('')).toMatch(/Ingresá/)
  })

  it('agrupa de a 4 y descarta lo que no es número', () => {
    expect(formatCardNumber('4242424242424242')).toBe('4242 4242 4242 4242')
    expect(formatCardNumber('4242-4242 abc')).toBe('4242 4242')
    expect(formatCardNumber('1'.repeat(25)).replace(/ /g, '')).toHaveLength(19)
  })
})

describe('titular y CVV', () => {
  it('pide nombre y apellido con letras (acepta acentos y ñ)', () => {
    expect(validateCardName('MARÍA NÚÑEZ')).toBeUndefined()
    expect(validateCardName('MARIA')).toMatch(/nombre y apellido/)
    expect(validateCardName('MARIA 123')).toMatch(/solo puede tener letras/)
    expect(validateCardName('   ')).toMatch(/Ingresá/)
  })

  it('CVV de 3 dígitos, o 4 para American Express', () => {
    expect(validateCvv('123', '4242 4242 4242 4242')).toBeUndefined()
    expect(validateCvv('12', '4242 4242 4242 4242')).toMatch(/3 dígitos/)
    expect(validateCvv('1234', '3782 822463 10005')).toBeUndefined()
    expect(formatCvv('12a345', '4242')).toBe('123')
  })

  it('validateCard junta solo los errores presentes', () => {
    expect(validateCard({ number: '4242 4242 4242 4242', name: 'MARIA GONZALEZ', expiry: '12/30', cvv: '123' }, NOW)).toEqual({})
    expect(Object.keys(validateCard({ number: '4242', name: 'X', expiry: '1223', cvv: '' }, NOW)).sort()).toEqual(['cvv', 'expiry', 'name', 'number'])
  })
})
