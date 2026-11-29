/**
 * Seeded demo examples (QUANTRA_SEED_EXAMPLES=1 / `seed_demo_entities.py
 * --examples`): every "Example · …" trade is LISTED on its product page (the
 * seed writes the portal Save row next to the trade), opens with its form
 * filled, sits on the default As-Of without a date block, and prices with one
 * click BY REFERENCE (the saved trade the daily roll keeps current) with
 * UI == wire == direct API parity.
 *
 * Skips on an install that was seeded without the examples.
 */
import { test, expect } from '@playwright/test'
import { gotoReady } from '../lib/ui'
import { apiGet, assertPricingParity, capturePricing, exampleDate, waitForRealData } from '../lib/api'

interface ExampleProduct {
  list: string
  table: string
  price: string
  name: string
  byRefKey: string
}

const EXAMPLES: ExampleProduct[] = [
  {
    list: '/products/ir-swap',
    table: '/v1/swaps/ir',
    price: '/v1/price/swap/ir',
    name: 'Example · EUR 5Y payer swap vs Euribor 6M',
    byRefKey: 'swap_id',
  },
  {
    list: '/products/swaption',
    table: '/v1/swaptions',
    price: '/v1/price/swaption',
    name: 'Example · EUR 1Y x 5Y payer swaption',
    byRefKey: 'swaption_id',
  },
  {
    list: '/products/fixed-rate-bond',
    table: '/v1/bonds/fixed',
    price: '/v1/price/bonds/fixed',
    name: 'Example · USD 10Y 5.25% fixed bond',
    byRefKey: 'bond_id',
  },
  {
    list: '/products/floating-rate-bond',
    table: '/v1/bonds/floating',
    price: '/v1/price/bonds/floating',
    name: 'Example · EUR 3Y FRN Euribor 6M + 50 bp',
    byRefKey: 'bond_id',
  },
  {
    list: '/products/cds',
    table: '/v1/cds',
    price: '/v1/price/cds',
    name: 'Example · EUR 5Y CDS protection buyer',
    byRefKey: 'cds_id',
  },
  {
    list: '/products/equity-options',
    table: '/v1/equity-options',
    price: '/v1/price/equity-option',
    name: 'Example · 1Y ATM equity call (spot 100)',
    byRefKey: 'equity_option_id',
  },
  {
    list: '/products/inflation-swaps',
    table: '/v1/swaps/inflation',
    price: '/v1/price/swaps/inflation',
    name: 'Example · EUR 5Y zero-coupon inflation swap',
    byRefKey: 'swap_id',
  },
]

// "Price", "Price Bond", "Price CDS", "Price Swaption", "Price Zero Coupon Swap"
const PRICE_BUTTON = /^Price( [A-Za-z -]+)?$/

async function hasExamples(request: import('@playwright/test').APIRequestContext) {
  // Searched: on a large install the examples are not on the first list page.
  const body = (await apiGet(request, `/v1/swaps/ir?limit=50&q=${encodeURIComponent('Example · ')}`)) as {
    items: Array<{ request?: Record<string, unknown> }>
  }
  return body.items.some(
    (i) => i.request?.__wrapper__ === true && String(i.request?.name ?? '').startsWith('Example · '),
  )
}

test.describe('Seeded demo examples', () => {
  test.beforeEach(async ({ request }) => {
    await waitForRealData(request)
    test.skip(!(await hasExamples(request)), 'install seeded without the demo examples')
  })

  for (const ex of EXAMPLES) {
    test(`${ex.name}: listed, opens, prices by reference at the default As-Of`, async ({
      page,
      request,
    }) => {
      // The examples roll to this date and the portal defaults its As-Of to it.
      const latest = { latest_date: await exampleDate(request) }

      await gotoReady(page, `${ex.list}?q=${encodeURIComponent(ex.name)}`)
      await page.getByText(ex.name, { exact: true }).first().click({ timeout: 20_000 })
      await expect(page).toHaveURL(new RegExp(`${ex.list}/example-`))

      // The rolled example sits on the portal's default As-Of: no date block.
      const asOf = page.locator('input[type="date"]').first()
      await expect(asOf).toHaveValue(latest.latest_date ?? '', { timeout: 20_000 })
      await expect(page.getByTestId('pricing-date-check')).toHaveCount(0)

      const exchangePromise = capturePricing(page, ex.price)
      await page.getByRole('button', { name: PRICE_BUTTON }).click()
      const exchange = await exchangePromise
      expect(exchange.requestBody[ex.byRefKey], 'priced by reference').toBeTruthy()
      expect(exchange.requestBody.as_of).toBe(latest.latest_date)

      const npv = page.locator('div:has(> p:text-is("NPV"))').locator('p').nth(1)
      await expect(npv).toBeVisible({ timeout: 30_000 })
      const { uiNpv } = await assertPricingParity(request, exchange, (await npv.textContent()) ?? '')
      expect(Number.isFinite(uiNpv)).toBe(true)
      test.info().annotations.push({ type: 'npv', description: `${ex.name}: ${uiNpv}` })
      console.log(`EXAMPLE_NPV\t${ex.name}\t${latest.latest_date}\t${uiNpv}`)
    })
  }
})
