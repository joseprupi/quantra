# What the platform needs from the engine

The platform prices everything through the
[quantraserver](https://github.com/joseprupi/quantraserver) engine. In a few
places the engine's request model does not express what the platform needs,
and the platform works around it. Each section below says what the platform
does today, why that is not exact, and what engine change would remove the
workaround. They are requests to the engine project, not engine bugs; the
numbers the platform returns today are described honestly in its responses
and documentation.

## 1. A par-yield bond helper for government curves

**Today.** The seeded "USD Treasury (public, daily)" curve is bootstrapped
from the U.S. Treasury daily par yields. Notes and bonds are semiannual
Actual/Actual (ISMA) coupon bonds that trade at par when their coupon equals
the published yield. The engine's `BondHelper` takes a clean price and a fixed
coupon with fixed schedule dates; it cannot take the coupon from a quote, and
its schedule does not roll with the curve date, so it cannot carry a pillar
that is "the bond with coupon = today's par yield, maturing N years from
settlement". The platform therefore states each pillar as a single-curve
`SwapHelper` whose fixed leg is the semiannual Actual/Actual (Bond) coupon and
whose floating leg forecasts and discounts on the curve being built. Under
QuantLib's par coupons the floating leg is worth DF(start) − DF(maturity), so
the helper means exactly "a semiannual bond paying the par yield is worth
par". The floating leg needs an index to build its schedule: the platform uses
the engine catalogue's `USD_LIBOR_6M`, which supplies only the 6-month
schedule (no LIBOR rate enters the bootstrap). The residual inaccuracy is the
spot lag: the helper settles T+2 where Treasury securities settle T+1.

**Request.** A bond helper that takes the coupon from a quote (price fixed at
par, or a quoted price with the coupon as a field), a tenor instead of fixed
dates (schedule generated from the evaluation date, settlement days and
calendar), and the bond's own settlement lag. Alternatively, a 6-month USD
schedule index that is not a LIBOR index, so the device at least carries an
honest name.

## 2. A separate accrual day counter for CDS curve helpers

**Today.** A par-spread credit curve is bootstrapped with `SpreadCdsHelper`s.
The engine passes the credit curve's `day_counter` to the helpers as the
premium-leg day counter, so one field means both "how the curve measures
time" and "how the quoted CDS accrues its premium". The platform defaults a
par-spread credit curve to Actual/360, the standard CDS premium basis, so the
helpers price the quotes the way the traded CDS accrues; the curve's time
measure is then Actual/360 as well. A flat-hazard curve keeps
Actual/365 Fixed. Using a different basis for the curve's time axis is not
possible.

**Request.** A `helper_day_counter` (premium accrual of the quoted CDS) on the
credit-curve spec, separate from the curve's own `day_counter`, with the
helper's last-period day counter beside it.

## 3. Bond analytics at the bond's settlement date

**Today.** For fixed-rate bonds the engine computes the clean price, the dirty
price, the accrued amount and the yield at the bond's settlement date (the
evaluation date plus the bond's settlement days), but duration, convexity and
the basis-point value at the request's settlement date, which the platform
sets to `as_of`. When a coupon falls between the two dates, the price and the
risk numbers in one response describe different cash-flow sets (in one test,
duration about 2 % low and BPS about 14 % high). The platform does not move
the request's settlement date to the bond's, because the other products read
that field as the valuation date.

**Request.** Compute the bond analytics at `bond->settlementDate()` (the date
the price already uses), or accept a per-bond settlement date for the
analytics.

## 4. A swap-index definition carried by the swaption request

**Today.** A swaption priced on a smile cube or a SABR surface needs a swap
index (the underlying swap's conventions, for the per-node ATM forwards). The
pricing request can only name a swap index from the engine catalogue, and the
platform offers the two that exist with the right conventions:
`EUR_SWAP_6M` and `EUR_SWAP_3M`. A cube built on any other conventions (GBP
SONIA, USD SOFR, a non-EUR IBOR) is refused with a 422 that names the two
supported ids, rather than priced on EUR conventions. The volatility tools
(`/v1/vol-surfaces/sample`, `/v1/calibrate-swaption-vol`) already send
explicit swap-index definitions; the pricing request has no field for one.

**Request.** Let the swaption pricing request (and the stored surface) carry
the swap-index definition (fixed-leg frequency, day counter, calendar,
convention, float index, spot days, kind IBOR or OIS), as the volatility
tools do, and use the catalogue only when the request names an id.
