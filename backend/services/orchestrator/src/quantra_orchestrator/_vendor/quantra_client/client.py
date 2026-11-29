# Vendored from the Quantra pricing engine, github.com/joseprupi/quantraserver,
# tag v0.17.5 (commit 85a57acf576ad806822fd6a5ff108d3b0c0d0f34), file clients/python/quantra_client/client.py.
# Licence: BSD 3-Clause, see LICENSE in this directory. Do not edit by hand:
# regenerate with backend/tools/regen_engine_bindings.sh (QUANTRA_ENGINE_REF).
# One scripted change: the bindings imports `quantra.X` point at
# quantra_common.engine_client._generated.quantra.X.
# --- end of vendoring header ---
"""
Quantra Python Client

A high-performance Python client for the Quantra distributed QuantLib pricing engine.
Uses FlatBuffers Object API for serialization and gRPC for transport.

Requests are built with the generated FlatBuffers Object API classes from the
`quantra` package (flatbuffers/python/), then passed to a Client method.

Example:
    from quantra_client import Client
    from quantra_common.engine_client._generated.quantra.PriceFixedRateBondRequest import PriceFixedRateBondRequestT

    request = PriceFixedRateBondRequestT()
    # ... populate request.pricing and request.bonds ...

    client = Client("localhost:50051")
    response = client.price_fixed_rate_bonds(request)
    print(f"NPV: {response.Bonds(0).Npv()}")

Prices only: set `request.priceOnly = True`; the response then holds one NPV
per trade in `Npvs(j)` (`response_npvs(response)`) and no per-trade entries.

See examples/price_bonds.py for a complete, runnable request.
"""

import grpc
import flatbuffers
from typing import Union, Optional

# =============================================================================
# Request Types (Object API - the "T" classes with .Pack() method)
# =============================================================================
from quantra_common.engine_client._generated.quantra.PriceFixedRateBondRequest import PriceFixedRateBondRequestT
from quantra_common.engine_client._generated.quantra.PriceFloatingRateBondRequest import PriceFloatingRateBondRequestT
from quantra_common.engine_client._generated.quantra.PriceZeroCouponBondRequest import PriceZeroCouponBondRequestT
from quantra_common.engine_client._generated.quantra.PriceCallableFixedRateBondRequest import PriceCallableFixedRateBondRequestT
from quantra_common.engine_client._generated.quantra.PriceVanillaSwapRequest import PriceVanillaSwapRequestT
from quantra_common.engine_client._generated.quantra.PriceOisSwapRequest import PriceOisSwapRequestT
from quantra_common.engine_client._generated.quantra.PriceBasisSwapRequest import PriceBasisSwapRequestT
from quantra_common.engine_client._generated.quantra.PriceZeroCouponSwapRequest import PriceZeroCouponSwapRequestT
from quantra_common.engine_client._generated.quantra.PriceFRARequest import PriceFRARequestT
from quantra_common.engine_client._generated.quantra.PriceFxForwardRequest import PriceFxForwardRequestT
from quantra_common.engine_client._generated.quantra.PriceCrossCurrencySwapRequest import PriceCrossCurrencySwapRequestT
from quantra_common.engine_client._generated.quantra.PriceCommoditySwapRequest import PriceCommoditySwapRequestT
from quantra_common.engine_client._generated.quantra.BuildCommodityCurvesRequest import BuildCommodityCurvesRequestT
from quantra_common.engine_client._generated.quantra.PriceStructuredNoteRequest import PriceStructuredNoteRequestT
from quantra_common.engine_client._generated.quantra.PriceEquityOptionRequest import PriceEquityOptionRequestT
from quantra_common.engine_client._generated.quantra.PriceCapFloorRequest import PriceCapFloorRequestT
from quantra_common.engine_client._generated.quantra.PriceSwaptionRequest import PriceSwaptionRequestT
from quantra_common.engine_client._generated.quantra.PriceCDSRequest import PriceCDSRequestT
from quantra_common.engine_client._generated.quantra.PriceZeroCouponInflationSwapRequest import PriceZeroCouponInflationSwapRequestT
from quantra_common.engine_client._generated.quantra.PriceYearOnYearInflationSwapRequest import PriceYearOnYearInflationSwapRequestT
from quantra_common.engine_client._generated.quantra.PriceYearOnYearInflationCapFloorRequest import PriceYearOnYearInflationCapFloorRequestT
from quantra_common.engine_client._generated.quantra.BootstrapCurvesRequest import BootstrapCurvesRequestT
from quantra_common.engine_client._generated.quantra.BootstrapInflationCurvesRequest import BootstrapInflationCurvesRequestT
from quantra_common.engine_client._generated.quantra.ValidateVolSurfaceRequest import ValidateVolSurfaceRequestT
from quantra_common.engine_client._generated.quantra.Pricing import PricingT
from quantra_common.engine_client._generated.quantra.RatesMarketData import RatesMarketDataT
from quantra_common.engine_client._generated.quantra.CreditMarketData import CreditMarketDataT
from quantra_common.engine_client._generated.quantra.VolatilityMarketData import VolatilityMarketDataT
from quantra_common.engine_client._generated.quantra.EquityMarketData import EquityMarketDataT
from quantra_common.engine_client._generated.quantra.InflationMarketData import InflationMarketDataT
from quantra_common.engine_client._generated.quantra.PricingOptions import PricingOptionsT

# =============================================================================
# Response Types (Reader classes - for deserializing responses)
# =============================================================================
from quantra_common.engine_client._generated.quantra.PriceFixedRateBondResponse import PriceFixedRateBondResponse
from quantra_common.engine_client._generated.quantra.PriceFloatingRateBondResponse import PriceFloatingRateBondResponse
from quantra_common.engine_client._generated.quantra.PriceZeroCouponBondResponse import PriceZeroCouponBondResponse
from quantra_common.engine_client._generated.quantra.PriceCallableFixedRateBondResponse import PriceCallableFixedRateBondResponse
from quantra_common.engine_client._generated.quantra.PriceVanillaSwapResponse import PriceVanillaSwapResponse
from quantra_common.engine_client._generated.quantra.PriceOisSwapResponse import PriceOisSwapResponse
from quantra_common.engine_client._generated.quantra.PriceBasisSwapResponse import PriceBasisSwapResponse
from quantra_common.engine_client._generated.quantra.PriceZeroCouponSwapResponse import PriceZeroCouponSwapResponse
from quantra_common.engine_client._generated.quantra.PriceFRAResponse import PriceFRAResponse
from quantra_common.engine_client._generated.quantra.PriceFxForwardResponse import PriceFxForwardResponse
from quantra_common.engine_client._generated.quantra.PriceCrossCurrencySwapResponse import PriceCrossCurrencySwapResponse
from quantra_common.engine_client._generated.quantra.PriceCommoditySwapResponse import PriceCommoditySwapResponse
from quantra_common.engine_client._generated.quantra.BuildCommodityCurvesResponse import BuildCommodityCurvesResponse
from quantra_common.engine_client._generated.quantra.PriceStructuredNoteResponse import PriceStructuredNoteResponse
from quantra_common.engine_client._generated.quantra.PriceEquityOptionResponse import PriceEquityOptionResponse
from quantra_common.engine_client._generated.quantra.PriceCapFloorResponse import PriceCapFloorResponse
from quantra_common.engine_client._generated.quantra.PriceSwaptionResponse import PriceSwaptionResponse
from quantra_common.engine_client._generated.quantra.PriceCDSResponse import PriceCDSResponse
from quantra_common.engine_client._generated.quantra.PriceZeroCouponInflationSwapResponse import PriceZeroCouponInflationSwapResponse
from quantra_common.engine_client._generated.quantra.PriceYearOnYearInflationSwapResponse import PriceYearOnYearInflationSwapResponse
from quantra_common.engine_client._generated.quantra.PriceYearOnYearInflationCapFloorResponse import PriceYearOnYearInflationCapFloorResponse
from quantra_common.engine_client._generated.quantra.BootstrapCurvesResponse import BootstrapCurvesResponse
from quantra_common.engine_client._generated.quantra.BootstrapInflationCurvesResponse import BootstrapInflationCurvesResponse
from quantra_common.engine_client._generated.quantra.ValidateVolSurfaceResponse import ValidateVolSurfaceResponse


class Client:
    """
    Quantra gRPC Client
    
    Connects to a Quantra pricing server and provides methods for pricing
    various financial instruments.
    
    Example:
        client = Client("localhost:50051")
        response = client.price_fixed_rate_bonds(request)
        for i in range(response.BondsLength()):
            bond = response.Bonds(i)
            print(f"Bond {i}: NPV = {bond.Npv()}")
    """
    
    # gRPC method paths
    METHODS = {
        'fixed_rate_bond': '/quantra.QuantraServer/PriceFixedRateBond',
        'floating_rate_bond': '/quantra.QuantraServer/PriceFloatingRateBond',
        'zero_coupon_bond': '/quantra.QuantraServer/PriceZeroCouponBond',
        'callable_fixed_rate_bond': '/quantra.QuantraServer/PriceCallableFixedRateBond',
        'vanilla_swap': '/quantra.QuantraServer/PriceVanillaSwap',
        'ois_swap': '/quantra.QuantraServer/PriceOisSwap',
        'basis_swap': '/quantra.QuantraServer/PriceBasisSwap',
        'zero_coupon_swap': '/quantra.QuantraServer/PriceZeroCouponSwap',
        'fra': '/quantra.QuantraServer/PriceFRA',
        'fx_forward': '/quantra.QuantraServer/PriceFxForward',
        'cross_currency_swap': '/quantra.QuantraServer/PriceCrossCurrencySwap',
        'commodity_swap': '/quantra.QuantraServer/PriceCommoditySwap',
        'build_commodity_curves': '/quantra.QuantraServer/BuildCommodityCurves',
        'structured_note': '/quantra.QuantraServer/PriceStructuredNote',
        'equity_option': '/quantra.QuantraServer/PriceEquityOption',
        'cap_floor': '/quantra.QuantraServer/PriceCapFloor',
        'swaption': '/quantra.QuantraServer/PriceSwaption',
        'cds': '/quantra.QuantraServer/PriceCDS',
        'zero_coupon_inflation_swap': '/quantra.QuantraServer/PriceZeroCouponInflationSwap',
        'year_on_year_inflation_swap': '/quantra.QuantraServer/PriceYearOnYearInflationSwap',
        'year_on_year_inflation_cap_floor':
            '/quantra.QuantraServer/PriceYearOnYearInflationCapFloor',
        'bootstrap_curves': '/quantra.QuantraServer/BootstrapCurves',
        'bootstrap_inflation_curves': '/quantra.QuantraServer/BootstrapInflationCurves',
        'validate_vol_surface': '/quantra.QuantraServer/ValidateVolSurface',
    }
    
    def __init__(
        self,
        target: str = "localhost:50051",
        secure: bool = False,
        credentials: Optional[grpc.ChannelCredentials] = None,
        options: Optional[list] = None,
        force_defaults: bool = False,
    ):
        """
        Initialize the Quantra client.
        
        Args:
            target: Server address in "host:port" format
            secure: Use TLS if True
            credentials: Optional gRPC credentials for secure connection
            options: Optional gRPC channel options
            force_defaults: pack requests with ForceDefaults(True): a scalar
                equal to its schema default is written to the wire too
                (needed only by request objects whose generated code gives
                a field the engine requires a non-null schema default)
        """
        self.target = target
        self.force_defaults = force_defaults
        
        # Default options for large messages
        default_options = [
            ('grpc.max_receive_message_length', 100 * 1024 * 1024),
            ('grpc.max_send_message_length', 100 * 1024 * 1024),
        ]
        channel_options = options or default_options
        
        if secure:
            creds = credentials or grpc.ssl_channel_credentials()
            self.channel = grpc.secure_channel(target, creds, options=channel_options)
        else:
            self.channel = grpc.insecure_channel(target, options=channel_options)
    
    def close(self):
        """Close the gRPC channel."""
        if self.channel:
            self.channel.close()
    
    def __enter__(self):
        return self
    
    def __exit__(self, exc_type, exc_val, exc_tb):
        self.close()
        return False
    
    # =========================================================================
    # Pricing Methods
    # =========================================================================
    
    def price_fixed_rate_bonds(
        self,
        request: PriceFixedRateBondRequestT
    ) -> PriceFixedRateBondResponse:
        """Price fixed rate bonds."""
        return self._call(
            'fixed_rate_bond',
            request,
            PriceFixedRateBondResponse
        )
    
    def price_floating_rate_bonds(
        self,
        request: PriceFloatingRateBondRequestT
    ) -> PriceFloatingRateBondResponse:
        """Price floating rate bonds."""
        return self._call(
            'floating_rate_bond',
            request,
            PriceFloatingRateBondResponse
        )
    
    def price_vanilla_swaps(
        self,
        request: PriceVanillaSwapRequestT
    ) -> PriceVanillaSwapResponse:
        """Price vanilla interest rate swaps: a VanillaSwap is two SwapLeg
        entries, fixedLeg (FixedCoupons) and floatingLeg (IborCoupons or
        CmsCoupons), each paid or received, in one currency, with its
        discounting curve (and forwarding curve on the floating leg) on the
        leg. The fields every coupon kind shares - notional (or per-period
        notionals), schedule, dayCounter, paymentConvention and the optional
        paymentCalendar / paymentLag - sit on the SwapLegT itself; the
        coupons union holds only the kind-specific ones (rate; index and
        spread; ...). The response carries legs[0] (fixed) / legs[1]
        (floating)."""
        return self._call(
            'vanilla_swap',
            request,
            PriceVanillaSwapResponse
        )

    def price_ois_swaps(
        self,
        request: PriceOisSwapRequestT
    ) -> PriceOisSwapResponse:
        """Price overnight-indexed swaps: an OisSwap is two SwapLeg entries,
        fixedLeg (FixedCoupons) and overnightLeg (OvernightCoupons), each
        paid or received, in the index's currency, curves on the legs. Both
        legs state their paymentCalendar and paymentLag on the leg (required
        here, so both legs pay on the lagged dates); notional, schedule and
        paymentConvention sit on the leg too, the coupons union holds only
        the kind-specific fields. The response carries legs[0] (fixed) /
        legs[1] (overnight)."""
        return self._call(
            'ois_swap',
            request,
            PriceOisSwapResponse
        )

    def price_basis_swaps(
        self,
        request: PriceBasisSwapRequestT
    ) -> PriceBasisSwapResponse:
        """Price basis swaps: a BasisSwap is two floating SwapLeg entries,
        leg1 and leg2 (IborCoupons or OvernightCoupons), each paid or
        received, in one currency, curves on the legs. The response carries
        legs[0] / legs[1] and the fair spread of the leg carrying the
        request's spread."""
        return self._call(
            'basis_swap',
            request,
            PriceBasisSwapResponse
        )
    
    def price_fras(
        self,
        request: PriceFRARequestT
    ) -> PriceFRAResponse:
        """Price Forward Rate Agreements."""
        return self._call(
            'fra',
            request,
            PriceFRAResponse
        )
    
    def price_fx_forwards(
        self,
        request: PriceFxForwardRequestT
    ) -> PriceFxForwardResponse:
        """Price outright FX forwards (FX spot in pricing.fx + one discount
        curve per currency)."""
        return self._call(
            'fx_forward',
            request,
            PriceFxForwardResponse
        )
    
    def price_cross_currency_swaps(
        self,
        request: PriceCrossCurrencySwapRequestT
    ) -> PriceCrossCurrencySwapResponse:
        """Price cross-currency swaps: two SwapLeg entries (FixedCoupons /
        IborCoupons / OvernightCoupons), each paid or received, in two
        currencies with principal exchanges; FX spot in pricing.fx, one
        discounting curve per leg."""
        return self._call(
            'cross_currency_swap',
            request,
            PriceCrossCurrencySwapResponse
        )
    
    def price_commodity_swaps(
        self,
        request: PriceCommoditySwapRequestT
    ) -> PriceCommoditySwapResponse:
        """Price commodity swaps: two legs, one paid and one received, each a
        fixed price or the average over each period's pricing days of a
        futures contract or a spot price (pricing.commodity), discounted on a
        pricing.rates curve."""
        return self._call(
            'commodity_swap',
            request,
            PriceCommoditySwapResponse
        )
    
    def build_commodity_curves(
        self,
        request: BuildCommodityCurvesRequestT
    ) -> BuildCommodityCurvesResponse:
        """Complete futures contracts whose months are only partly priced:
        every live month without a price is interpolated from the quoted live
        months. Each result contract pastes into
        pricing.commodity.contracts of a commodity swap request."""
        return self._call(
            'build_commodity_curves',
            request,
            BuildCommodityCurvesResponse
        )
    
    def price_structured_notes(
        self,
        request: PriceStructuredNoteRequestT
    ) -> PriceStructuredNoteResponse:
        """Price structured notes on equity-index baskets (autocallables,
        Phoenix / Athena coupons, capital barriers) by Monte Carlo: equity
        underlyings, Black vols, FX spots/vols for quanto underlyings and a
        correlation matrix in pricing; one result per note with its standard
        error, terms echo, seasoning resolution and model echo."""
        return self._call(
            'structured_note',
            request,
            PriceStructuredNoteResponse
        )
    
    def price_cap_floors(
        self,
        request: PriceCapFloorRequestT
    ) -> PriceCapFloorResponse:
        """Price interest rate caps and floors."""
        return self._call(
            'cap_floor',
            request,
            PriceCapFloorResponse
        )
    
    def price_swaptions(
        self,
        request: PriceSwaptionRequestT
    ) -> PriceSwaptionResponse:
        """Price swaptions. The underlying is a VanillaSwap or an OisSwap
        in the same SwapLeg shape as the swap endpoints: both legs name the
        same discounting curve, the floating leg its forwarding curve; the
        PriceSwaption wrapper carries only the volatility and model ids."""
        return self._call(
            'swaption',
            request,
            PriceSwaptionResponse
        )
    
    def price_cds(
        self,
        request: PriceCDSRequestT
    ) -> PriceCDSResponse:
        """Price Credit Default Swaps."""
        return self._call(
            'cds',
            request,
            PriceCDSResponse
        )
    
    def price_zero_coupon_bonds(
        self,
        request: PriceZeroCouponBondRequestT
    ) -> PriceZeroCouponBondResponse:
        """Price zero-coupon bonds."""
        return self._call(
            'zero_coupon_bond',
            request,
            PriceZeroCouponBondResponse
        )

    def price_callable_fixed_rate_bonds(
        self,
        request: PriceCallableFixedRateBondRequestT
    ) -> PriceCallableFixedRateBondResponse:
        """Price callable (and puttable) fixed-rate bonds."""
        return self._call(
            'callable_fixed_rate_bond',
            request,
            PriceCallableFixedRateBondResponse
        )

    def price_zero_coupon_swaps(
        self,
        request: PriceZeroCouponSwapRequestT
    ) -> PriceZeroCouponSwapResponse:
        """Price zero-coupon interest rate swaps."""
        return self._call(
            'zero_coupon_swap',
            request,
            PriceZeroCouponSwapResponse
        )

    def price_equity_options(
        self,
        request: PriceEquityOptionRequestT
    ) -> PriceEquityOptionResponse:
        """Price equity options (vanilla, digital, barrier; European,
        American or Bermudan exercise)."""
        return self._call(
            'equity_option',
            request,
            PriceEquityOptionResponse
        )

    def price_zero_coupon_inflation_swaps(
        self,
        request: PriceZeroCouponInflationSwapRequestT
    ) -> PriceZeroCouponInflationSwapResponse:
        """Price zero-coupon inflation swaps."""
        return self._call(
            'zero_coupon_inflation_swap',
            request,
            PriceZeroCouponInflationSwapResponse
        )

    def price_year_on_year_inflation_swaps(
        self,
        request: PriceYearOnYearInflationSwapRequestT
    ) -> PriceYearOnYearInflationSwapResponse:
        """Price year-on-year inflation swaps."""
        return self._call(
            'year_on_year_inflation_swap',
            request,
            PriceYearOnYearInflationSwapResponse
        )

    def price_year_on_year_inflation_cap_floors(
        self,
        request: PriceYearOnYearInflationCapFloorRequestT
    ) -> PriceYearOnYearInflationCapFloorResponse:
        """Price year-on-year inflation caps and floors."""
        return self._call(
            'year_on_year_inflation_cap_floor',
            request,
            PriceYearOnYearInflationCapFloorResponse
        )

    def bootstrap_curves(
        self,
        request: BootstrapCurvesRequestT
    ) -> BootstrapCurvesResponse:
        """Bootstrap yield curves and return sampled measures (DF, zero rates, forward rates)."""
        return self._call(
            'bootstrap_curves',
            request,
            BootstrapCurvesResponse
        )

    def bootstrap_inflation_curves(
        self,
        request: BootstrapInflationCurvesRequestT
    ) -> BootstrapInflationCurvesResponse:
        """Bootstrap inflation curves and sample zero/YoY measures on a date grid."""
        return self._call(
            'bootstrap_inflation_curves',
            request,
            BootstrapInflationCurvesResponse
        )

    def validate_vol_surface(
        self,
        request: ValidateVolSurfaceRequestT
    ) -> ValidateVolSurfaceResponse:
        """Test an equity Black vol surface in pricing (grid, SVI or SSVI
        payload, constant or term vol) against a sheet of listed option
        quotes: the Black-76 fit of every quote, the local-vol arbitrage
        scan as a structured note reads it and, opt-in, the Monte Carlo
        repricing of the quotes; band summaries and verdicts."""
        return self._call(
            'validate_vol_surface',
            request,
            ValidateVolSurfaceResponse
        )
    
    # =========================================================================
    # Internal Methods
    # =========================================================================
    
    def _call(self, method: str, request, response_class):
        """
        Make a gRPC call.
        
        Args:
            method: Method name key from METHODS dict
            request: Request object with .Pack() method
            response_class: Response class with .GetRootAs() method
            
        Returns:
            Deserialized response object
        """
        # 1. Serialize: Pack the Object API request into FlatBuffer bytes
        builder = flatbuffers.Builder(1024)
        builder.ForceDefaults(self.force_defaults)
        packed = request.Pack(builder)
        builder.Finish(packed)
        request_bytes = bytes(builder.Output())
        
        # 2. Call: Send bytes over gRPC
        unary_call = self.channel.unary_unary(
            self.METHODS[method],
            request_serializer=lambda x: x,
            response_deserializer=lambda x: x,
        )
        
        try:
            response_bytes = unary_call(request_bytes)
        except grpc.RpcError as e:
            raise QuantraError(f"gRPC error: {e.code()} - {e.details()}",
                               code=e.code(), details=_error_details(e)) from e
        
        # 3. Deserialize: Return the Reader (not unpacked - more efficient)
        return response_class.GetRootAs(response_bytes, 0)


class QuantraError(Exception):
    """Exception raised for Quantra client errors.

    `code`: the gRPC status code (None when the error is not a gRPC one).
    `details`: the error's structured details as a dict (for example the
    reason of a refused commodity curve build), None when the engine sent
    none."""

    def __init__(self, message, code=None, details=None):
        super().__init__(message)
        self.code = code
        self.details = details


def _error_details(error):
    """The structured details the engine sends in the trailing metadata key
    'quantra-error-details-bin' (a JSON object), or None."""
    import json
    try:
        trailers = error.trailing_metadata() or ()
    except Exception:
        return None
    for key, value in trailers:
        if key == "quantra-error-details-bin":
            if isinstance(value, bytes):
                value = value.decode("utf-8")
            return json.loads(value)
    return None


def response_npvs(response):
    """The `npvs` of a pricing response to a request sent with `price_only`
    (`request.priceOnly = True`): one NPV per trade in request order, a numpy
    array when numpy is importable, else a list of floats. The per-trade
    list of such a response is empty."""
    try:
        import numpy  # noqa: F401
    except ImportError:
        return [response.Npvs(j) for j in range(response.NpvsLength())]
    return response.NpvsAsNumpy() if response.NpvsLength() else numpy.zeros(0)


# =============================================================================
# Convenience Exports
# =============================================================================

# Re-export commonly used types for building requests
from quantra_common.engine_client._generated.quantra.Pricing import PricingT
from quantra_common.engine_client._generated.quantra.TermStructure import TermStructureT
from quantra_common.engine_client._generated.quantra.Schedule import ScheduleT
from quantra_common.engine_client._generated.quantra.PointsWrapper import PointsWrapperT
from quantra_common.engine_client._generated.quantra.DepositHelper import DepositHelperT
from quantra_common.engine_client._generated.quantra.SwapHelper import SwapHelperT
from quantra_common.engine_client._generated.quantra.BondHelper import BondHelperT
from quantra_common.engine_client._generated.quantra.FRAHelper import FRAHelperT
from quantra_common.engine_client._generated.quantra.FutureHelper import FutureHelperT
from quantra_common.engine_client._generated.quantra.Yield import YieldT
from quantra_common.engine_client._generated.quantra.IndexDef import IndexDefT
from quantra_common.engine_client._generated.quantra.IndexRef import IndexRefT
from quantra_common.engine_client._generated.quantra.IndexType import IndexType
from quantra_common.engine_client._generated.quantra.Fixing import FixingT

# NEW: Vol Surface types (typed by product family)
from quantra_common.engine_client._generated.quantra.VolSurfaceSpec import VolSurfaceSpecT
from quantra_common.engine_client._generated.quantra.OptionletVolSpec import OptionletVolSpecT
from quantra_common.engine_client._generated.quantra.SwaptionVolSpec import SwaptionVolSpecT
from quantra_common.engine_client._generated.quantra.SwaptionVolConstantSpec import SwaptionVolConstantSpecT
from quantra_common.engine_client._generated.quantra.SwaptionVolAtmMatrixSpec import SwaptionVolAtmMatrixSpecT
from quantra_common.engine_client._generated.quantra.SwaptionVolSmileCubeSpec import SwaptionVolSmileCubeSpecT
from quantra_common.engine_client._generated.quantra.SwaptionSabrParamsSpec import SwaptionSabrParamsSpecT
from quantra_common.engine_client._generated.quantra.SwaptionSabrCalibrateSpec import SwaptionSabrCalibrateSpecT
from quantra_common.engine_client._generated.quantra.SwaptionVolPayload import SwaptionVolPayload
from quantra_common.engine_client._generated.quantra.Period import PeriodT
from quantra_common.engine_client._generated.quantra.QuoteMatrix2D import QuoteMatrix2DT
from quantra_common.engine_client._generated.quantra.QuoteTensor3D import QuoteTensor3DT
from quantra_common.engine_client._generated.quantra.BlackVolSpec import BlackVolSpecT
from quantra_common.engine_client._generated.quantra.IrVolBaseSpec import IrVolBaseSpecT
from quantra_common.engine_client._generated.quantra.BlackVolBaseSpec import BlackVolBaseSpecT
from quantra_common.engine_client._generated.quantra.VolPayload import VolPayload

# NEW: Model types
from quantra_common.engine_client._generated.quantra.ModelSpec import ModelSpecT
from quantra_common.engine_client._generated.quantra.CapFloorModelSpec import CapFloorModelSpecT
from quantra_common.engine_client._generated.quantra.SwaptionModelSpec import SwaptionModelSpecT
from quantra_common.engine_client._generated.quantra.EquityVanillaModelSpec import EquityVanillaModelSpecT
from quantra_common.engine_client._generated.quantra.ModelPayload import ModelPayload

# NEW: Quote types
from quantra_common.engine_client._generated.quantra.QuoteSpec import QuoteSpecT

# Bonds
from quantra_common.engine_client._generated.quantra.FixedRateBond import FixedRateBondT
from quantra_common.engine_client._generated.quantra.PriceFixedRateBond import PriceFixedRateBondT
from quantra_common.engine_client._generated.quantra.FloatingRateBond import FloatingRateBondT
from quantra_common.engine_client._generated.quantra.PriceFloatingRateBond import PriceFloatingRateBondT

# Swaps (SwapLeg model: every leg is a SwapLegT whose couponsType /
# coupons union is one of FixedCouponsT, IborCouponsT, OvernightCouponsT,
# CmsCouponsT; results come back as SwapLegResult per leg)
from quantra_common.engine_client._generated.quantra.SwapLeg import SwapLegT
from quantra_common.engine_client._generated.quantra.SwapLegResult import SwapLegResultT
from quantra_common.engine_client._generated.quantra.SwapCoupons import SwapCoupons
from quantra_common.engine_client._generated.quantra.FixedCoupons import FixedCouponsT
from quantra_common.engine_client._generated.quantra.IborCoupons import IborCouponsT
from quantra_common.engine_client._generated.quantra.OvernightCoupons import OvernightCouponsT
from quantra_common.engine_client._generated.quantra.CmsCoupons import CmsCouponsT
from quantra_common.engine_client._generated.quantra.VanillaSwap import VanillaSwapT
from quantra_common.engine_client._generated.quantra.PriceVanillaSwap import PriceVanillaSwapT
from quantra_common.engine_client._generated.quantra.OisSwap import OisSwapT
from quantra_common.engine_client._generated.quantra.PriceOisSwap import PriceOisSwapT
from quantra_common.engine_client._generated.quantra.BasisSwap import BasisSwapT
from quantra_common.engine_client._generated.quantra.PriceBasisSwap import PriceBasisSwapT

# FRA
from quantra_common.engine_client._generated.quantra.FRA import FRAT
from quantra_common.engine_client._generated.quantra.PriceFRA import PriceFRAT

# FX market data and FX forward
from quantra_common.engine_client._generated.quantra.FxSpotSpec import FxSpotSpecT
from quantra_common.engine_client._generated.quantra.FxMarketData import FxMarketDataT
from quantra_common.engine_client._generated.quantra.FxForward import FxForwardT
from quantra_common.engine_client._generated.quantra.PriceFxForward import PriceFxForwardT

# Cross-currency swap (two SwapLegT entries in two currencies)
from quantra_common.engine_client._generated.quantra.CrossCurrencySwap import CrossCurrencySwapT
from quantra_common.engine_client._generated.quantra.PriceCrossCurrencySwap import PriceCrossCurrencySwapT

# Commodity swap (fixed / futures / spot legs; commodity market data)
from quantra_common.engine_client._generated.quantra.CommodityMarketData import CommodityMarketDataT
from quantra_common.engine_client._generated.quantra.CommodityContractSpec import CommodityContractSpecT
from quantra_common.engine_client._generated.quantra.CommodityContractMonth import CommodityContractMonthT
from quantra_common.engine_client._generated.quantra.CommodityContractFixing import CommodityContractFixingT
from quantra_common.engine_client._generated.quantra.CommoditySpotSpec import CommoditySpotSpecT
from quantra_common.engine_client._generated.quantra.CommoditySpotPoint import CommoditySpotPointT
from quantra_common.engine_client._generated.quantra.CommoditySpotFixing import CommoditySpotFixingT
from quantra_common.engine_client._generated.quantra.CommodityPeriods import CommodityPeriodsT
from quantra_common.engine_client._generated.quantra.CommodityPeriod import CommodityPeriodT
from quantra_common.engine_client._generated.quantra.CommodityQuantity import CommodityQuantityT
from quantra_common.engine_client._generated.quantra.CommodityFixedPrice import CommodityFixedPriceT
from quantra_common.engine_client._generated.quantra.FuturesFloatingPrice import FuturesFloatingPriceT
from quantra_common.engine_client._generated.quantra.SpotFloatingPrice import SpotFloatingPriceT
from quantra_common.engine_client._generated.quantra.CommoditySwapLeg import CommoditySwapLegT
from quantra_common.engine_client._generated.quantra.CommoditySwap import CommoditySwapT
from quantra_common.engine_client._generated.quantra.PriceCommoditySwap import PriceCommoditySwapT
from quantra_common.engine_client._generated.quantra.CommodityCurveBuild import CommodityCurveBuildT
from quantra_common.engine_client._generated.quantra.CommodityAverageQuote import CommodityAverageQuoteT
from quantra_common.engine_client._generated.quantra.CommodityLegPrice import CommodityLegPrice  # Union type discriminator

# Structured note (basket autocallables; correlation market data)
from quantra_common.engine_client._generated.quantra.StructuredNote import StructuredNoteT
from quantra_common.engine_client._generated.quantra.BasketUnderlying import BasketUnderlyingT
from quantra_common.engine_client._generated.quantra.QuantoSpec import QuantoSpecT
from quantra_common.engine_client._generated.quantra.ObservationEvent import ObservationEventT
from quantra_common.engine_client._generated.quantra.CouponRule import CouponRuleT
from quantra_common.engine_client._generated.quantra.CapitalProtection import CapitalProtectionT
from quantra_common.engine_client._generated.quantra.UpsideParticipation import UpsideParticipationT
from quantra_common.engine_client._generated.quantra.MonteCarloSpec import MonteCarloSpecT
from quantra_common.engine_client._generated.quantra.CorrelationMatrixSpec import CorrelationMatrixSpecT
from quantra_common.engine_client._generated.quantra.CorrelationMarketData import CorrelationMarketDataT

# Cap/Floor
from quantra_common.engine_client._generated.quantra.CapFloor import CapFloorT
from quantra_common.engine_client._generated.quantra.PriceCapFloor import PriceCapFloorT

# Swaption
from quantra_common.engine_client._generated.quantra.Swaption import SwaptionT
from quantra_common.engine_client._generated.quantra.PriceSwaption import PriceSwaptionT

# CDS
from quantra_common.engine_client._generated.quantra.CDS import CDST
from quantra_common.engine_client._generated.quantra.PriceCDS import PriceCDST
from quantra_common.engine_client._generated.quantra.CreditCurveSpec import CreditCurveSpecT
from quantra_common.engine_client._generated.quantra.CdsHelperConventions import CdsHelperConventionsT
from quantra_common.engine_client._generated.quantra.CdsQuote import CdsQuoteT
from quantra_common.engine_client._generated.quantra.CdsModelSpec import CdsModelSpecT

# Enums
from quantra_common.engine_client._generated.quantra.enums.DayCounter import DayCounter
from quantra_common.engine_client._generated.quantra.enums.Calendar import Calendar
from quantra_common.engine_client._generated.quantra.enums.BusinessDayConvention import BusinessDayConvention
from quantra_common.engine_client._generated.quantra.enums.Frequency import Frequency
from quantra_common.engine_client._generated.quantra.enums.TimeUnit import TimeUnit
from quantra_common.engine_client._generated.quantra.enums.DateGenerationRule import DateGenerationRule
from quantra_common.engine_client._generated.quantra.enums.Interpolator import Interpolator
from quantra_common.engine_client._generated.quantra.enums.CommodityCurveInterpolation import CommodityCurveInterpolation
from quantra_common.engine_client._generated.quantra.enums.CommodityCurveRule import CommodityCurveRule
from quantra_common.engine_client._generated.quantra.enums.CommodityCurveStatus import CommodityCurveStatus
from quantra_common.engine_client._generated.quantra.enums.CommodityMonthSource import CommodityMonthSource
from quantra_common.engine_client._generated.quantra.enums.CommodityQuoteStatus import CommodityQuoteStatus
from quantra_common.engine_client._generated.quantra.enums.BootstrapTrait import BootstrapTrait
from quantra_common.engine_client._generated.quantra.enums.Compounding import Compounding
from quantra_common.engine_client._generated.quantra.enums.RateAveragingType import RateAveragingType
from quantra_common.engine_client._generated.quantra.enums.SwapType import SwapType
from quantra_common.engine_client._generated.quantra.enums.PayReceive import PayReceive
from quantra_common.engine_client._generated.quantra.enums.FRAType import FRAType
from quantra_common.engine_client._generated.quantra.enums.FxDirection import FxDirection
from quantra_common.engine_client._generated.quantra.enums.SwapFlowKind import SwapFlowKind
from quantra_common.engine_client._generated.quantra.enums.CommodityQuantityBasis import CommodityQuantityBasis
from quantra_common.engine_client._generated.quantra.enums.CommodityPriceSource import CommodityPriceSource
from quantra_common.engine_client._generated.quantra.enums.CapFloorType import CapFloorType
from quantra_common.engine_client._generated.quantra.enums.ExerciseType import ExerciseType
from quantra_common.engine_client._generated.quantra.enums.SettlementType import SettlementType
from quantra_common.engine_client._generated.quantra.enums.ProtectionSide import ProtectionSide
from quantra_common.engine_client._generated.quantra.enums.VolatilityType import VolatilityType
from quantra_common.engine_client._generated.quantra.enums.IrModelType import IrModelType
from quantra_common.engine_client._generated.quantra.enums.EquityModelType import EquityModelType
from quantra_common.engine_client._generated.quantra.enums.CdsEngineType import CdsEngineType
from quantra_common.engine_client._generated.quantra.enums.CdsHelperModel import CdsHelperModel
from quantra_common.engine_client._generated.quantra.Point import Point  # Union type discriminator


__all__ = [
    # Client
    'Client',
    'QuantraError',
    'response_npvs',
    
    # Request types
    'PriceFixedRateBondRequestT',
    'PriceFloatingRateBondRequestT',
    'PriceZeroCouponBondRequestT',
    'PriceCallableFixedRateBondRequestT',
    'PriceZeroCouponSwapRequestT',
    'PriceEquityOptionRequestT',
    'PriceZeroCouponInflationSwapRequestT',
    'PriceYearOnYearInflationSwapRequestT',
    'PriceYearOnYearInflationCapFloorRequestT',
    'PriceVanillaSwapRequestT',
    'PriceOisSwapRequestT',
    'PriceBasisSwapRequestT',
    'PriceFRARequestT',
    'PriceFxForwardRequestT',
    'PriceCrossCurrencySwapRequestT',
    'PriceCommoditySwapRequestT',
    'BuildCommodityCurvesRequestT',
    'PriceStructuredNoteRequestT',
    'PriceCapFloorRequestT',
    'PriceSwaptionRequestT',
    'PriceCDSRequestT',
    'BootstrapCurvesRequestT',
    'BootstrapInflationCurvesRequestT',
    
    # Response types
    'PriceFixedRateBondResponse',
    'PriceFloatingRateBondResponse',
    'PriceZeroCouponBondResponse',
    'PriceCallableFixedRateBondResponse',
    'PriceZeroCouponSwapResponse',
    'PriceEquityOptionResponse',
    'PriceZeroCouponInflationSwapResponse',
    'PriceYearOnYearInflationSwapResponse',
    'PriceYearOnYearInflationCapFloorResponse',
    'PriceVanillaSwapResponse',
    'PriceOisSwapResponse',
    'PriceBasisSwapResponse',
    'PriceFRAResponse',
    'PriceFxForwardResponse',
    'PriceCrossCurrencySwapResponse',
    'PriceCommoditySwapResponse',
    'BuildCommodityCurvesResponse',
    'PriceStructuredNoteResponse',
    'PriceCapFloorResponse',
    'PriceSwaptionResponse',
    'PriceCDSResponse',
    'BootstrapCurvesResponse',
    'BootstrapInflationCurvesResponse',
    
    # Building blocks
    'PricingT',
    'RatesMarketDataT',
    'CreditMarketDataT',
    'VolatilityMarketDataT',
    'EquityMarketDataT',
    'InflationMarketDataT',
    'PricingOptionsT',
    'TermStructureT',
    'ScheduleT',
    'PointsWrapperT',
    'DepositHelperT',
    'SwapHelperT',
    'BondHelperT',
    'FRAHelperT',
    'FutureHelperT',
    'YieldT',
    'IndexDefT',
    'IndexRefT',
    'IndexType',
    'FixingT',
    
    # NEW: Vol Surface types
    'VolSurfaceSpecT',
    'OptionletVolSpecT',
    'SwaptionVolSpecT',
    'SwaptionVolConstantSpecT',
    'SwaptionVolAtmMatrixSpecT',
    'SwaptionVolSmileCubeSpecT',
    'SwaptionSabrParamsSpecT',
    'SwaptionSabrCalibrateSpecT',
    'SwaptionVolPayload',
    'PeriodT',
    'QuoteMatrix2DT',
    'QuoteTensor3DT',
    'BlackVolSpecT',
    'IrVolBaseSpecT',
    'BlackVolBaseSpecT',
    'VolPayload',
    
    # NEW: Model types
    'ModelSpecT',
    'CapFloorModelSpecT',
    'SwaptionModelSpecT',
    'EquityVanillaModelSpecT',
    'ModelPayload',
    
    # NEW: Quote types
    'QuoteSpecT',
    
    # Instruments
    'FixedRateBondT',
    'PriceFixedRateBondT',
    'FloatingRateBondT',
    'PriceFloatingRateBondT',
    'SwapLegT',
    'SwapLegResultT',
    'SwapCoupons',
    'FixedCouponsT',
    'IborCouponsT',
    'OvernightCouponsT',
    'CmsCouponsT',
    'VanillaSwapT',
    'PriceVanillaSwapT',
    'OisSwapT',
    'PriceOisSwapT',
    'BasisSwapT',
    'PriceBasisSwapT',
    'FRAT',
    'PriceFRAT',
    'FxSpotSpecT',
    'FxMarketDataT',
    'FxForwardT',
    'PriceFxForwardT',
    'CrossCurrencySwapT',
    'PriceCrossCurrencySwapT',
    'CommodityMarketDataT',
    'CommodityContractSpecT',
    'CommodityContractMonthT',
    'CommodityContractFixingT',
    'CommoditySpotSpecT',
    'CommoditySpotPointT',
    'CommoditySpotFixingT',
    'CommodityPeriodsT',
    'CommodityPeriodT',
    'CommodityQuantityT',
    'CommodityFixedPriceT',
    'FuturesFloatingPriceT',
    'SpotFloatingPriceT',
    'CommoditySwapLegT',
    'CommoditySwapT',
    'PriceCommoditySwapT',
    'CommodityCurveBuildT',
    'CommodityAverageQuoteT',
    'CommodityLegPrice',
    'CommodityQuantityBasis',
    'CommodityPriceSource',
    'StructuredNoteT',
    'BasketUnderlyingT',
    'QuantoSpecT',
    'ObservationEventT',
    'CouponRuleT',
    'CapitalProtectionT',
    'UpsideParticipationT',
    'MonteCarloSpecT',
    'CorrelationMatrixSpecT',
    'CorrelationMarketDataT',
    'CapFloorT',
    'PriceCapFloorT',
    'SwaptionT',
    'PriceSwaptionT',
    'CDST',
    'PriceCDST',
    'CreditCurveSpecT',
    'CdsHelperConventionsT',
    'CdsQuoteT',
    'CdsModelSpecT',
    
    # Enums
    'DayCounter',
    'Calendar',
    'BusinessDayConvention',
    'Frequency',
    'TimeUnit',
    'DateGenerationRule',
    'Interpolator',
    'CommodityCurveInterpolation',
    'CommodityCurveRule',
    'CommodityCurveStatus',
    'CommodityMonthSource',
    'CommodityQuoteStatus',
    'BootstrapTrait',
    'Compounding',
    'RateAveragingType',
    'SwapType',
    'PayReceive',
    'FRAType',
    'FxDirection',
    'SwapFlowKind',
    'CapFloorType',
    'ExerciseType',
    'SettlementType',
    'ProtectionSide',
    'VolatilityType',
    'IrModelType',
    'EquityModelType',
    'CdsEngineType',
    'CdsHelperModel',
    'Point',
]