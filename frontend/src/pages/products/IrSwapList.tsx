import ProductListPage from '../../components/products/ProductListPage';
import { entityUi } from '../../components/ui/entityUi';
import { irSwapStore } from '../../lib/storage/swaps';

export default function IrSwapList() {
  return (
    <ProductListPage
      store={irSwapStore}
      ui={entityUi.swap}
      subtitle="Vanilla fixed-for-floating interest rate swaps"
      basePath="/products/ir-swap"
      entityPath="/v1/swaps/ir"
      kind="swaps_ir"
      pricedIdKey="swapId"
      productSlug="ir-swaps"
      newLabel="New swap"
    />
  );
}
