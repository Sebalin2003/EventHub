import { useState } from 'react'
import type { UserProfile } from '../types'
import { LanguageSelect, useI18n } from '../i18n'
import BrandLogo from './shared/BrandLogo'
import { useToast } from './shared/Ui'
import { MIN_PASSWORD_LENGTH, register, RegisterError, validateRegistration } from '../api/auth'
import type { RegisterData, RegisterErrorCode, RegisterField } from '../api/auth'

type Props = {
  onRegistered: (user: UserProfile) => void
  onLogin: () => void
  onGuest: () => void
}

const EMPTY: RegisterData = { firstName: '', lastName: '', email: '', password: '', confirmPassword: '' }

const labelStyle: React.CSSProperties = {
  display: 'block', fontFamily: 'var(--font-mono)', fontSize: '0.68rem', letterSpacing: '0.1em',
  textTransform: 'uppercase', color: 'var(--color-muted-foreground)', marginBottom: '0.4rem',
}
const inputStyle = (invalid: boolean): React.CSSProperties => ({
  width: '100%', padding: '0.65rem 0.9rem', border: `1px solid ${invalid ? '#a02020' : 'var(--color-border)'}`,
  borderRadius: 'var(--radius)', fontFamily: 'var(--font-body)', fontSize: '0.875rem', backgroundColor: '#fff',
  color: 'var(--color-foreground)', boxSizing: 'border-box',
})
const helpStyle: React.CSSProperties = { margin: '0.35rem 0 0', fontSize: '0.78rem', color: 'var(--color-muted-foreground)' }
const errorStyle: React.CSSProperties = { margin: '0.35rem 0 0', fontSize: '0.8rem', color: '#a02020' }

const SUBMIT_ERRORS: Record<RegisterErrorCode, 'emailTaken' | 'registerInvalid' | 'registerUnavailable' | 'accountCreatedLogin'> = {
  EMAIL_TAKEN: 'emailTaken',
  INVALID: 'registerInvalid',
  UNAVAILABLE: 'registerUnavailable',
  CREATED_LOGIN_FAILED: 'accountCreatedLogin',
}

/** Alta de cuenta de asistente contra POST /auth/register; al terminar inicia sesión con el JWT real. */
export default function RegisterPage({ onRegistered, onLogin, onGuest }: Props) {
  const { t } = useI18n()
  const { notify } = useToast()
  const [form, setForm] = useState<RegisterData>(EMPTY)
  const [touched, setTouched] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [submitError, setSubmitError] = useState<RegisterErrorCode | null>(null)

  const errors = touched ? validateRegistration(form) : {}

  const update = (field: RegisterField) => (event: React.ChangeEvent<HTMLInputElement>) => {
    setForm(current => ({ ...current, [field]: event.target.value }))
    setSubmitError(null)
  }

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault()
    setTouched(true)
    if (submitting || Object.keys(validateRegistration(form)).length > 0) return
    setSubmitting(true)
    setSubmitError(null)
    try {
      const user = await register(form)
      notify(t('accountCreated', { name: user.name.split(' ')[0] }), 'success')
      onRegistered(user)
    } catch (error) {
      setSubmitError(error instanceof RegisterError ? error.code : 'UNAVAILABLE')
      setSubmitting(false)
    }
  }

  const field = (name: RegisterField, label: string, type: string, autoComplete: string, help?: string) => {
    const error = errors[name]
    const describedBy = [help ? `register-${name}-help` : '', error ? `register-${name}-error` : ''].filter(Boolean).join(' ') || undefined
    return (
      <div>
        <label htmlFor={`register-${name}`} style={labelStyle}>{label}</label>
        <input
          id={`register-${name}`}
          name={name}
          type={type}
          autoComplete={autoComplete}
          value={form[name]}
          onChange={update(name)}
          required
          aria-invalid={Boolean(error)}
          aria-describedby={describedBy}
          minLength={type === 'password' ? MIN_PASSWORD_LENGTH : undefined}
          style={inputStyle(Boolean(error))}
        />
        {help && <p id={`register-${name}-help`} style={helpStyle}>{help}</p>}
        {error && <p id={`register-${name}-error`} style={errorStyle}>{t(error)}</p>}
      </div>
    )
  }

  return (
    <div style={{ minHeight: '100vh', display: 'flex', flexDirection: 'column', backgroundColor: 'var(--color-background)' }}>
      <div className="login-brand-bar">
        <BrandLogo />
        <div className="login-brand-actions">
          <LanguageSelect compact />
          <button type="button" onClick={onGuest} className="button button--dark-ghost">{t('exploreGuest')}</button>
        </div>
      </div>

      <main style={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '3rem 1rem' }}>
        <div style={{ width: '100%', maxWidth: 520 }}>
          <h1 style={{ fontFamily: 'var(--font-display)', fontSize: '2.4rem', fontWeight: 600, letterSpacing: '-0.03em', color: 'var(--color-primary)', margin: '0 0 0.5rem' }}>
            {t('createAccount')}
          </h1>
          <p style={{ color: 'var(--color-muted-foreground)', margin: '0 0 2rem', fontSize: '0.9rem' }}>{t('registerBody')}</p>

          <form onSubmit={handleSubmit} noValidate style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: '1rem' }}>
              {field('firstName', t('firstName'), 'text', 'given-name')}
              {field('lastName', t('lastName'), 'text', 'family-name')}
            </div>
            {field('email', t('email'), 'email', 'email')}
            {field('password', t('password'), 'password', 'new-password', t('passwordHint'))}
            {field('confirmPassword', t('confirmPassword'), 'password', 'new-password')}

            <div role="alert" aria-live="assertive">
              {submitError && <p style={{ ...errorStyle, margin: 0 }}>{t(SUBMIT_ERRORS[submitError])}</p>}
            </div>

            <button type="submit" disabled={submitting} aria-busy={submitting} style={{
              padding: '0.8rem', border: 'none', borderRadius: 'var(--radius)', backgroundColor: 'var(--color-primary)',
              color: '#fff', fontFamily: 'var(--font-body)', fontWeight: 600, fontSize: '0.95rem',
              cursor: submitting ? 'wait' : 'pointer', opacity: submitting ? 0.75 : 1,
            }}>
              {submitting ? t('creatingAccount') : t('createAccount')}
            </button>
          </form>

          <p style={{ margin: '1.5rem 0 0', fontSize: '0.875rem', color: 'var(--color-muted-foreground)' }}>
            {t('haveAccount')}{' '}
            <button type="button" onClick={onLogin} style={{ border: 'none', background: 'none', padding: 0, color: 'var(--color-primary)', fontWeight: 600, textDecoration: 'underline', cursor: 'pointer', fontSize: 'inherit', fontFamily: 'inherit' }}>
              {t('signInInstead')}
            </button>
          </p>
        </div>
      </main>
    </div>
  )
}
