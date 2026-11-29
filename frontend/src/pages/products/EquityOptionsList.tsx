import ProductListPage from '../../components/products/ProductListPage';
import { entityUi } from '../../components/ui/entityUi';
import { equityOptionStore } from '../../lib/storage/equityOptions';

export default function EquityOptionsList() {
  return (
    <ProductListPage
      store={equityOptionStore}
      ui={entityUi.equityOption}
      subtitle="European equity options priced with Black-Scholes"
      basePath="/products/equity-options"
      entityPath="/v1/equity-options"
      kind="equity_options"
      pricedIdKey="equityOptionId"
      productSlug="equity-options"
      newLabel="New equity option"
    />
  );
}
