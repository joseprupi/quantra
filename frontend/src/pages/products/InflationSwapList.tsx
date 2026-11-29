import ProductListPage from '../../components/products/ProductListPage';
import { entityUi } from '../../components/ui/entityUi';
import { inflationSwapStore } from '../../lib/storage/inflationSwaps';

export default function InflationSwapList() {
  return (
    <ProductListPage
      store={inflationSwapStore}
      ui={entityUi.inflationSwap}
      subtitle="Zero-coupon and year-on-year inflation swaps"
      basePath="/products/inflation-swaps"
      entityPath="/v1/swaps/inflation"
      kind="swaps_inflation"
      pricedIdKey="swapsInflationId"
      productSlug="inflation-swaps"
      newLabel="New inflation swap"
    />
  );
}
