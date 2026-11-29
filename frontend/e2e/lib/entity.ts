/**
 * Steps on the editor frame and list page every saved thing shares
 * (products and reference data alike): status, Save, Save as, Rename,
 * Delete with Restore, row actions, Recently deleted.
 */
import { expect, type Page } from '@playwright/test'

/** The editor shows its saved state ("Saved" or "Saved hh:mm"). */
export async function expectSaved(page: Page, timeout = 20_000) {
  await expect(page.getByTestId('entity-status')).toHaveText(/^Saved/, { timeout })
}

export async function expectUnsaved(page: Page) {
  // Reference data says "Unsaved changes"; trade pages "Edited since save".
  await expect(page.getByTestId('entity-status')).toHaveText(/^(Unsaved changes|Edited since save)$/)
}

/** Click Save in the header bar and wait for the saved state. */
export async function clickSave(page: Page) {
  await page.getByTestId('entity-save').click()
  await expectSaved(page)
}

/** Open the editor's ⋯ menu and pick an item by its test id. */
export async function editorMenu(page: Page, itemTestId: string) {
  await page.getByTestId('entity-menu').click()
  await page.getByTestId(itemTestId).click()
}

/** Save as a new entity with the given name; resolves once the new one is saved. */
export async function saveAs(page: Page, name: string) {
  const before = page.url()
  await editorMenu(page, 'entity-save-as')
  const dialog = page.getByTestId('entity-name-dialog')
  await dialog.locator('input').fill(name)
  await page.getByTestId('entity-name-dialog-confirm').click()
  await expect(page).not.toHaveURL(before, { timeout: 20_000 })
  await expectSaved(page)
}

/** Rename the saved entity through the ⋯ menu. */
export async function rename(page: Page, name: string) {
  await editorMenu(page, 'entity-rename')
  await page.getByTestId('entity-name-dialog').locator('input').fill(name)
  await page.getByTestId('entity-name-dialog-confirm').click()
  await expect(page.getByTestId('entity-title')).toHaveText(name, { timeout: 20_000 })
}

/** Delete the open entity; the editor returns to its list. */
export async function deleteFromEditor(page: Page, listPath: RegExp) {
  await editorMenu(page, 'entity-delete')
  await page.getByTestId('entity-delete-confirm').click()
  await expect(page).toHaveURL(listPath, { timeout: 20_000 })
}

/** On a list page: open the row menu of `name` and pick `label`. */
export async function rowAction(page: Page, name: string, label: string) {
  await page.getByRole('button', { name: `Actions for ${name}`, exact: true }).click()
  await page.getByRole('menuitem', { name: label }).click()
}

/** Click a list row by its exact name (first column). */
export async function openRow(page: Page, name: string) {
  await page.getByTestId('entity-list-row').filter({ has: page.getByRole('link', { name, exact: true }) }).first().click()
}

/** Restore from the "Deleted X" notice the list shows after a delete. */
export async function restoreFromNotice(page: Page, name: string) {
  const notice = page.getByTestId('deleted-notice')
  await expect(notice).toContainText(`Deleted “${name}”.`)
  await notice.getByRole('button', { name: 'Restore' }).click()
  await expect(page.getByTestId('restored-notice')).toContainText(`Restored “${name}”.`, { timeout: 20_000 })
}
