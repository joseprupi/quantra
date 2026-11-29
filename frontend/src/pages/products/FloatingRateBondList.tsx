import ProductListPage from '../../components/products/ProductListPage';
import { entityUi } from '../../components/ui/entityUi';
import { floatingBondTradeStore } from '../../lib/storage/bonds';

export default function FloatingRateBondList() {
  return (
    <ProductListPage
      store={floatingBondTradeStore}
      ui={entityUi.floatingRateBond}
      subtitle="Floating-rate notes priced from discount and forecast curves"
      basePath="/products/floating-rate-bond"
      entityPath="/v1/bonds/floating"
      kind="bonds_floating"
      pricedIdKey="bondId"
      productSlug="floating-rate-bonds"
      newLabel="New floating rate bond"
    />
  );
}
