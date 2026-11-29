import ProductListPage from '../../components/products/ProductListPage';
import { entityUi } from '../../components/ui/entityUi';
import { swaptionStore } from '../../lib/storage/swaptions';

export default function SwaptionList() {
  return (
    <ProductListPage
      store={swaptionStore}
      ui={entityUi.swaption}
      subtitle="Options on vanilla interest rate swaps"
      basePath="/products/swaption"
      entityPath="/v1/swaptions"
      kind="swaptions"
      pricedIdKey="swaptionId"
      productSlug="swaptions"
      newLabel="New swaption"
    />
  );
}
