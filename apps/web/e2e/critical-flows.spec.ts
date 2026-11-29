import { expect, test } from '@playwright/test'
import {
  gotoHome,
  loginWithCredentials,
  loginWithDemo,
  mainNav,
  navigatePublic,
  openEventFromExplore,
  openExplore,
  openLogin,
  openRegister,
  uniqueEmail,
} from './helpers'

/**
 * Eje A - 5 escenarios críticos de punta a punta.
 * Corren contra el stack Docker real (web + API + PostgreSQL + RabbitMQ).
 */

test.describe('Eje A - escenarios críticos E2E', () => {
  test('A1. El asistente inicia sesión con credenciales reales y accede al catálogo', async ({ page }) => {
    await gotoHome(page)

    await loginWithCredentials(page, 'maria@eventhub.com.ar')

    // El JWT real queda persistido y la navegación privada aparece.
    const token = await page.evaluate(() => localStorage.getItem('eventhub-access-token'))
    expect(token).toBeTruthy()

    await expect(mainNav(page).getByRole('button', { name: 'Mis entradas', exact: true })).toBeVisible()
    await expect(page.getByText('María', { exact: true })).toBeVisible()
    await expect(page.locator('.event-card').first()).toBeVisible()
    await expect(page.getByRole('heading', { name: 'Eventos destacados' })).toBeVisible()
  })

  test('A2. Un visitante explora, filtra por categoría y abre el detalle de un evento', async ({ page }) => {
    await gotoHome(page)
    await openExplore(page)

    await page.getByLabel('Categoría').selectOption('webinar')
    await expect(page.locator('.event-card').first()).toBeVisible()
    await expect(page.getByText('2 eventos', { exact: true })).toBeVisible()

    await page.getByRole('textbox', { name: 'Buscar', exact: true }).fill('E-commerce')
    await expect(page.getByText('1 evento', { exact: true })).toBeVisible()

    await page.getByRole('button', { name: /E-commerce para Emprendimientos/ }).click()
    await expect(page.getByRole('heading', { level: 1, name: 'E-commerce para Emprendimientos' })).toBeVisible()
    await expect(page.getByRole('heading', { name: 'Entradas', exact: true })).toBeVisible()
    await expect(page.getByRole('button', { name: 'Elegir entradas' })).toBeVisible()
  })

  test('A3. El asistente completa una compra y la entrada aparece en Mis entradas', async ({ page }) => {
    await gotoHome(page)
    await loginWithCredentials(page, 'maria@eventhub.com.ar')
    await openEventFromExplore(page, 'E-commerce', 'E-commerce para Emprendimientos')

    await page.getByRole('button', { name: 'Elegir entradas' }).click()
    await expect(page.getByRole('heading', { level: 1, name: 'Checkout' })).toBeVisible()

    await page.locator('.ticket-choice label').first().click()
    await expect(page.getByRole('radio').first()).toBeChecked()

    await page.getByRole('button', { name: 'Añadir una entrada' }).click()
    await expect(page.locator('.quantity-control output')).toHaveText('2')

    await page.getByRole('button', { name: 'Reservar y continuar' }).click()
    await expect(page.getByRole('heading', { name: 'Medio de pago' })).toBeVisible()
    await expect(page.getByRole('timer')).toBeVisible()

    await page.getByPlaceholder('4242 4242 4242 4242').fill('4242424242424242')
    await page.getByPlaceholder('NOMBRE APELLIDO').fill('MARIA GONZALEZ')
    await page.getByPlaceholder('MM/AA').fill('12/30')
    await page.getByPlaceholder('123').fill('123')

    await page.getByRole('button', { name: /Confirmar compra/ }).click()

    await expect(page.getByRole('heading', { level: 1, name: 'Compra confirmada' })).toBeVisible()
    await expect(page.getByText(/fue aprobada por/)).toBeVisible()
    await expect(page.locator('.ticket-preview')).toHaveCount(2)

    await page.getByRole('button', { name: 'Ver mis entradas' }).click()
    await expect(page.getByRole('heading', { level: 1, name: 'Mis entradas' })).toBeVisible()
    const row = page.locator('.ticket-row').filter({ hasText: 'E-commerce para Emprendimientos' }).first()
    await expect(row).toBeVisible()

    // El código visible es el mismo que valida el staff en la puerta (no el UUID interno).
    await row.locator('.ticket-row__summary').click()
    await expect(row.locator('.ticket-qr small')).toHaveText(/^EVT-[0-9A-F]{16}$/)

    // «Mis compras» refleja la orden real y no ofrece un reembolso local que no existiría en el backend.
    await mainNav(page).getByRole('button', { name: 'Mis compras', exact: true }).click()
    const purchase = page.locator('.purchase').filter({ hasText: 'E-commerce para Emprendimientos' }).filter({ hasText: 'CONFIRMADO' }).first()
    if (!(await purchase.locator('.purchase__detail').isVisible())) await purchase.locator('.purchase__summary').click()
    await expect(purchase.getByRole('button', { name: 'Ver 2 entradas' })).toBeVisible()
    await expect(purchase.getByRole('button', { name: 'Solicitar cancelación' })).toHaveCount(0)
    await expect(purchase.getByText(/contactá al organizador del evento/)).toBeVisible()
  })

  test('A4. El organizador crea y publica un evento desde el asistente de 5 pasos', async ({ page }) => {
    const title = `Evento E2E ${Date.now()}`

    await gotoHome(page)
    await loginWithDemo(page, 'Organizador')
    await expect(page.getByRole('heading', { name: 'Dashboard' })).toBeVisible()

    await page.getByRole('button', { name: 'Crear evento', exact: true }).click()
    await expect(page.getByRole('heading', { name: 'Crear nuevo evento' })).toBeVisible()

    // Paso 1 - Información
    await page.getByPlaceholder('Cumbre de Innovación 2026').fill(title)
    await page.getByPlaceholder('Describe el evento...').fill('Evento creado por la suite E2E de Playwright.')
    await page.locator('input[type="datetime-local"]').first().fill('2027-03-15T10:00')
    await page.locator('input[type="datetime-local"]').nth(1).fill('2027-03-15T18:00')
    await page.getByRole('button', { name: 'Siguiente →' }).click()

    // Paso 2 - Ubicación
    await page.getByPlaceholder('Centro de Convenciones...').fill('Centro de Convenciones E2E')
    await page.getByPlaceholder('Calle, número, código postal').fill('Av. Test 123')
    await page.getByPlaceholder('Madrid').fill('CABA')
    await page.getByPlaceholder('500').fill('120')
    await page.getByRole('button', { name: 'Siguiente →' }).click()

    // Paso 3 - Entradas
    await page.getByPlaceholder('General, VIP, Premium...').fill('Entrada E2E')
    await page.getByPlaceholder('0', { exact: true }).fill('15000')
    await page.getByPlaceholder('100', { exact: true }).fill('80')
    await page.getByPlaceholder('¿Qué incluye esta entrada?').fill('Acceso general al evento.')
    await page.getByRole('button', { name: 'Siguiente →' }).click()

    // Paso 4 - Configuración (valores por defecto válidos)
    await page.getByRole('button', { name: 'Siguiente →' }).click()

    // Paso 5 - Publicación
    await expect(page.getByRole('heading', { name: 'Vista previa y publicación' })).toBeVisible()
    await expect(page.getByText(title, { exact: true })).toBeVisible()
    await page.getByRole('button', { name: 'Publicar evento →' }).click()

    await expect(page.getByRole('heading', { level: 1, name: 'Mis eventos' })).toBeVisible()
    await expect(page.getByText(title, { exact: false })).toBeVisible()
    await expect(page.getByText('Publicado', { exact: true }).first()).toBeVisible()
  })

  test('A5. El login rechaza credenciales inválidas sin otorgar sesión', async ({ page }) => {
    await gotoHome(page)
    await openLogin(page)
    await page.getByRole('button', { name: 'Con credenciales' }).click()
    await page.locator('input[type="email"]').fill('maria@eventhub.com.ar')
    await page.locator('input[type="password"]').fill('incorrecta')
    await page.getByRole('button', { name: 'Iniciar sesión', exact: true }).click()

    await expect(page.getByText('Credenciales inválidas')).toBeVisible()
    await expect(page.getByRole('heading', { name: 'Iniciar sesión', exact: true })).toBeVisible()
    expect(await page.evaluate(() => localStorage.getItem('eventhub-access-token'))).toBeNull()
  })

  test('A6. La compra crea una entrada real y otro navegador detecta el segundo uso', async ({ browser }) => {
    const buyerContext = await browser.newContext()
    const staffContext = await browser.newContext()
    const buyer = await buyerContext.newPage()
    const staff = await staffContext.newPage()

    await gotoHome(buyer)
    await loginWithCredentials(buyer, 'maria@eventhub.com.ar')
    await openEventFromExplore(buyer, 'E-commerce', 'E-commerce para Emprendimientos')
    await buyer.getByRole('button', { name: 'Elegir entradas' }).click()
    await buyer.locator('.ticket-choice label').first().click()
    await buyer.getByRole('button', { name: 'Reservar y continuar' }).click()
    await buyer.getByPlaceholder('4242 4242 4242 4242').fill('4242424242424242')
    await buyer.getByPlaceholder('NOMBRE APELLIDO').fill('MARIA GONZALEZ')
    await buyer.getByPlaceholder('MM/AA').fill('12/30')
    await buyer.getByPlaceholder('123').fill('123')
    await buyer.getByRole('button', { name: /Confirmar compra/ }).click()
    await expect(buyer.getByRole('heading', { level: 1, name: 'Compra confirmada' })).toBeVisible()

    const ticketCode = await buyer.evaluate(async () => {
      const token = localStorage.getItem('eventhub-access-token')
      const response = await fetch('/api/tickets/me', { headers: token ? { Authorization: `Bearer ${token}` } : {} })
      const tickets = await response.json() as Array<{ code: string }>
      return tickets[0]?.code
    })
    expect(ticketCode).toBeTruthy()

    await gotoHome(staff)
    await loginWithDemo(staff, 'Staff')
    await staff.getByRole('button', { name: /E-commerce para Emprendimientos/ }).click()
    const scanInput = staff.getByPlaceholder('TKT-xxx...')
    await scanInput.fill(ticketCode!)
    await staff.getByRole('button', { name: 'Validar' }).click()
    await expect(staff.getByText('Entrada válida', { exact: true })).toBeVisible()

    await scanInput.fill(ticketCode!)
    await staff.getByRole('button', { name: 'Validar' }).click()
    await expect(staff.getByText('Entrada ya utilizada', { exact: true })).toBeVisible()

    await buyerContext.close()
    await staffContext.close()
  })

  test('A9. Un pago rechazado muestra el motivo y permite reintentar con otra tarjeta', async ({ page }) => {
    await gotoHome(page)
    await loginWithCredentials(page, 'javier@eventhub.com.ar')
    await openEventFromExplore(page, 'E-commerce', 'E-commerce para Emprendimientos')
    await page.getByRole('button', { name: 'Elegir entradas' }).click()
    await page.locator('.ticket-choice label').first().click()
    await page.getByRole('button', { name: 'Reservar y continuar' }).click()

    const fillCard = async (number: string) => {
      await page.getByPlaceholder('4242 4242 4242 4242').fill(number)
      await page.getByPlaceholder('NOMBRE APELLIDO').fill('JAVIER ROMERO')
      await page.getByPlaceholder('MM/AA').fill('12/30')
      await page.getByPlaceholder('123').fill('123')
      await page.getByRole('button', { name: /Confirmar compra/ }).click()
    }

    // Tarjeta de prueba que el mock SOAP rechaza por fondos insuficientes (pasa Luhn).
    const rejected = page.waitForResponse(response => /\/api\/orders\/[^/]+\/pay$/.test(new URL(response.url()).pathname))
    await fillCard('4242424242014001')
    expect((await rejected).status()).toBe(402)
    await expect(page.locator('.form-error').filter({ hasText: 'Fondos insuficientes' })).toBeVisible()

    // La orden rechazada se canceló: el checkout vuelve a la reserva y el reintento crea una orden nueva.
    await expect(page.getByRole('button', { name: 'Reservar y continuar' })).toBeVisible()
    await page.getByRole('button', { name: 'Reservar y continuar' }).click()
    await expect(page.getByRole('heading', { name: 'Medio de pago' })).toBeVisible()
    await fillCard('4242424242424242')
    await expect(page.getByRole('heading', { level: 1, name: 'Compra confirmada' })).toBeVisible()
  })

  test('A7. Un visitante crea su cuenta y queda con sesión iniciada', async ({ page }) => {
    const email = uniqueEmail('alta')
    await gotoHome(page)
    await openRegister(page)

    await page.getByLabel('Nombre', { exact: true }).fill('Valentina')
    await page.getByLabel('Apellido', { exact: true }).fill('Suárez')
    await page.getByLabel('Email', { exact: true }).fill(email)
    await page.getByLabel('Contraseña', { exact: true }).fill('clave-segura-1')
    await page.getByLabel('Repetir contraseña', { exact: true }).fill('clave-segura-1')

    const registered = page.waitForResponse(response => response.url().includes('/api/auth/register') && response.request().method() === 'POST')
    const loggedIn = page.waitForResponse(response => response.url().includes('/api/auth/login') && response.request().method() === 'POST')
    await page.getByRole('button', { name: 'Crear cuenta', exact: true }).click()

    // La cuenta se crea en la API real y la sesión usa un JWT real.
    expect((await registered).status(), 'el alta debe persistir en la API real').toBe(201)
    expect((await loggedIn).status()).toBe(200)
    await expect(page.getByText('Cuenta creada. ¡Te damos la bienvenida, Valentina!')).toBeVisible()
    await expect(mainNav(page).getByRole('button', { name: 'Mis entradas', exact: true })).toBeVisible()
    await expect(page.getByText('Valentina', { exact: true })).toBeVisible()
    expect(await page.evaluate(() => localStorage.getItem('eventhub-access-token'))).toBeTruthy()
  })

  test('A8. El registro valida el formulario y rechaza un email ya registrado', async ({ page }) => {
    await gotoHome(page)
    await openRegister(page)
    let registerCalls = 0
    page.on('request', request => { if (request.url().includes('/api/auth/register')) registerCalls++ })

    // Validación en el cliente: campos vacíos y contraseñas distintas no llegan a la API.
    await page.getByRole('button', { name: 'Crear cuenta', exact: true }).click()
    await expect(page.getByText('Este campo es obligatorio.').first()).toBeVisible()
    await expect(page.getByLabel('Nombre', { exact: true })).toHaveAttribute('aria-invalid', 'true')

    await page.getByLabel('Nombre', { exact: true }).fill('María')
    await page.getByLabel('Apellido', { exact: true }).fill('González')
    await page.getByLabel('Email', { exact: true }).fill('maria@eventhub.com.ar')
    await page.getByLabel('Contraseña', { exact: true }).fill('clave-segura-1')
    await page.getByLabel('Repetir contraseña', { exact: true }).fill('otra-clave-123')
    await page.getByRole('button', { name: 'Crear cuenta', exact: true }).click()
    await expect(page.getByText('Las contraseñas no coinciden.')).toBeVisible()
    expect(registerCalls).toBe(0)

    // Email ya registrado: la API responde 409 y no se otorga sesión.
    await page.getByLabel('Repetir contraseña', { exact: true }).fill('clave-segura-1')
    const conflict = page.waitForResponse(response => response.url().includes('/api/auth/register'))
    await page.getByRole('button', { name: 'Crear cuenta', exact: true }).click()
    expect((await conflict).status()).toBe(409)
    await expect(page.getByText('Ya existe una cuenta con ese email.')).toBeVisible()
    await expect(page.getByRole('heading', { level: 1, name: 'Crear cuenta' })).toBeVisible()
    expect(await page.evaluate(() => localStorage.getItem('eventhub-access-token'))).toBeNull()
  })
})
