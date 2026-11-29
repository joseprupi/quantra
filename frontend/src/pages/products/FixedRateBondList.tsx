import ProductListPage from '../../components/products/ProductListPage';
import { entityUi } from '../../components/ui/entityUi';
import { fixedBondTradeStore } from '../../lib/storage/bonds';

export default function FixedRateBondList() {
  return (
    <ProductListPage
      store={fixedBondTradeStore}
      ui={entityUi.fixedRateBond}
      subtitle="Fixed-coupon bonds priced from a discount curve"
      basePath="/products/fixed-rate-bond"
      entityPath="/v1/bonds/fixed"
      kind="bonds_fixed"
      pricedIdKey="bondId"
      productSlug="fixed-rate-bonds"
      newLabel="New fixed rate bond"
    />
  );
}
