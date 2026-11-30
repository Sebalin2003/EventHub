import { expect, test, type Page } from '@playwright/test'
import { gotoHome, loginAsNewBuyer, loginWithCredentials, loginWithDemo, openEventFromExplore } from './helpers'

/**
 * Lo que compra una persona tiene que verse en los otros perfiles aunque usen otro navegador:
 * cada perfil corre en un contexto separado (sin localStorage compartido), igual que dispositivos distintos.
 */

async function reserveEcommerceTicket(page: Page) {
  await openEventFromExplore(page, 'E-commerce', 'E-commerce para Emprendimientos')
  await page.getByRole('button', { name: 'Elegir entradas' }).click()
  await page.locator('.ticket-choice label').first().click()
  await page.getByRole('button', { name: 'Reservar y continuar' }).click()
  await expect(page.getByRole('heading', { name: 'Medio de pago' })).toBeVisible()
}

test.describe('Backoffice y validación de tarjeta', () => {
  test('A10. El vencimiento se formatea solo y los datos inválidos se frenan antes de cobrar', async ({ page }) => {
    await loginAsNewBuyer(page, 'a10')
    await reserveEcommerceTicket(page)

    const payRequests: string[] = []
    page.on('request', request => {
      if (/\/api\/orders\/[^/]+\/pay$/.test(new URL(request.url()).pathname)) payRequests.push(request.url())
    })

    const expiry = page.getByPlaceholder('MM/AA')
    await expiry.pressSequentially('1223')
    await expect(expiry).toHaveValue('12/23')

    await page.getByPlaceholder('4242 4242 4242 4242').pressSequentially('4242424242424241')
    await expect(page.getByPlaceholder('4242 4242 4242 4242')).toHaveValue('4242 4242 4242 4241')
    await page.getByPlaceholder('NOMBRE APELLIDO').fill('MARIA GONZALEZ')
    await page.getByPlaceholder('123').fill('123')
    await page.getByRole('button', { name: /Confirmar compra/ }).click()

    await expect(page.getByText('La tarjeta está vencida.')).toBeVisible()
    await expect(page.getByText('El número de tarjeta no es válido. Revisá que esté bien escrito.')).toBeVisible()
    await expect(expiry).toHaveAttribute('aria-invalid', 'true')
    expect(payRequests, 'con datos inválidos no se llama a la API de pago').toHaveLength(0)

    // Corregidos los datos, la compra sale y la API recibe el vencimiento.
    await page.getByPlaceholder('4242 4242 4242 4242').fill('4242424242424242')
    await expiry.fill('1230')
    await expect(expiry).toHaveValue('12/30')
    const paid = page.waitForRequest(request => /\/api\/orders\/[^/]+\/pay$/.test(new URL(request.url()).pathname))
    await page.getByRole('button', { name: /Confirmar compra/ }).click()
    expect((await paid).postDataJSON()).toEqual({ card: '4242424242424242', expiry: '12/30' })
    await expect(page.getByRole('heading', { level: 1, name: 'Compra confirmada' })).toBeVisible()
  })

  test('A11. Una compra hecha en otro navegador aparece para el organizador, el staff y el admin', async ({ browser }) => {
    const buyerContext = await browser.newContext()
    const buyer = await buyerContext.newPage()
    const buyerEmail = await loginAsNewBuyer(buyer, 'a11')
    await reserveEcommerceTicket(buyer)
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
    await buyerContext.close()

    // Organizador dueño del evento en la base (Río Plata Producciones, el organizador demo), en otro navegador:
    // ve la venta con el comprador y el medio de pago.
    const organizerContext = await browser.newContext()
    const organizer = await organizerContext.newPage()
    await gotoHome(organizer)
    await loginWithDemo(organizer, 'Organizador')
    await organizer.getByRole('button', { name: 'Ventas', exact: true }).click()
    const sale = organizer.getByRole('row').filter({ hasText: buyerEmail })
    await expect(sale).toBeVisible()
    await expect(sale).toContainText('E-commerce para Emprendimientos')
    await expect(sale).toContainText('Tarjeta')
    await expect(sale).toContainText('confirmado')
    await organizer.getByRole('button', { name: 'Asistentes', exact: true }).click()
    await expect(organizer.getByRole('row').filter({ hasText: ticketCode! })).toBeVisible()
    await organizerContext.close()

    // Otro organizador no ve ventas de eventos ajenos.
    const otherContext = await browser.newContext()
    const other = await otherContext.newPage()
    await gotoHome(other)
    await loginWithCredentials(other, 'hola@comunidaddigital.ar')
    await other.getByRole('button', { name: 'Ventas', exact: true }).click()
    await expect(other.getByRole('heading', { level: 1, name: 'Ventas' })).toBeVisible()
    await expect(other.getByRole('row').filter({ hasText: buyerEmail })).toHaveCount(0)
    await otherContext.close()

    // Staff en la puerta: la entrada figura en la lista de ingreso y, al escanearla, queda como ingresada.
    const staffContext = await browser.newContext()
    const staff = await staffContext.newPage()
    await gotoHome(staff)
    await loginWithDemo(staff, 'Staff')
    await staff.getByRole('button', { name: /E-commerce para Emprendimientos/ }).click()
    const attendees = staff.getByRole('region', { name: 'Lista de asistentes' })
    await attendees.getByLabel('Buscar asistente').fill(ticketCode!)
    await expect(attendees.getByText(ticketCode!, { exact: false })).toBeVisible()
    await expect(attendees).toContainText('Pendiente')
    await staff.getByPlaceholder('TKT-xxx...').fill(ticketCode!)
    await staff.getByRole('button', { name: 'Validar' }).click()
    await expect(staff.getByText('Entrada válida', { exact: true })).toBeVisible()
    await expect(attendees).toContainText('Ingresó')
    await staffContext.close()

    // Administrador: el pago aparece en el backoffice.
    const adminContext = await browser.newContext()
    const admin = await adminContext.newPage()
    await gotoHome(admin)
    await loginWithDemo(admin, 'Administrador')
    await admin.getByRole('button', { name: 'Pagos', exact: true }).click()
    const payment = admin.getByRole('row').filter({ hasText: buyerEmail })
    await expect(payment).toBeVisible()
    await expect(payment).toContainText('Tarjeta')
    await expect(payment).toContainText('Aprobado')
    await adminContext.close()
  })

  test('A12. El QR de la entrada descargada es real: el staff lo lee y consume la entrada una sola vez', async ({ browser }, testInfo) => {
    // Comprador: compra y descarga su entrada en PNG desde «Mis entradas».
    const buyerContext = await browser.newContext()
    const buyer = await buyerContext.newPage()
    await loginAsNewBuyer(buyer, 'a12')
    await reserveEcommerceTicket(buyer)
    await buyer.getByPlaceholder('4242 4242 4242 4242').fill('4242424242424242')
    await buyer.getByPlaceholder('NOMBRE APELLIDO').fill('MARIA GONZALEZ')
    await buyer.getByPlaceholder('MM/AA').fill('12/30')
    await buyer.getByPlaceholder('123').fill('123')
    await buyer.getByRole('button', { name: /Confirmar compra/ }).click()
    await expect(buyer.getByRole('heading', { level: 1, name: 'Compra confirmada' })).toBeVisible()
    await buyer.getByRole('button', { name: 'Ver mis entradas' }).click()
    const row = buyer.locator('.ticket-row').filter({ hasText: 'E-commerce para Emprendimientos' }).first()
    await row.locator('.ticket-row__summary').click()
    const code = (await row.locator('.ticket-qr small').textContent())!.trim()
    expect(code).toMatch(/^EVT-[0-9A-F]{16}$/)
    await expect(row.getByRole('img', { name: `Código QR de la entrada ${code}` })).toBeVisible()
    const download = buyer.waitForEvent('download')
    await row.getByRole('button', { name: 'Descargar PNG' }).click()
    const ticketPng = testInfo.outputPath(`${code}.png`)
    await (await download).saveAs(ticketPng)
    await buyerContext.close()

    // Staff en otro navegador: sube la imagen al lector (sin cámara en el CI) y la entrada se consume.
    const staffContext = await browser.newContext()
    const staff = await staffContext.newPage()
    await gotoHome(staff)
    await loginWithDemo(staff, 'Staff')
    await staff.getByRole('button', { name: /E-commerce para Emprendimientos/ }).click()

    const scanImage = async () => {
      await staff.getByRole('button', { name: 'Escanear con la cámara' }).click()
      const dialog = staff.getByRole('dialog', { name: 'Escanear entrada' })
      await expect(dialog).toBeVisible()
      await dialog.getByLabel('Subir imagen del QR').setInputFiles(ticketPng)
      await expect(dialog).toBeHidden()
    }

    const validated = staff.waitForRequest(request => request.url().includes(`/check-in/${code}/scan`))
    await scanImage()
    await validated
    await expect(staff.getByText('Entrada válida', { exact: true })).toBeVisible()
    const attendees = staff.getByRole('region', { name: 'Lista de asistentes' })
    await attendees.getByLabel('Buscar asistente').fill(code)
    await expect(attendees).toContainText('Ingresó')

    // La misma imagen otra vez: la API rechaza el segundo uso.
    await scanImage()
    await expect(staff.getByText('Entrada ya utilizada', { exact: true })).toBeVisible()
    await staffContext.close()
  })
})
