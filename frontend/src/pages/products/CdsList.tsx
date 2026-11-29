import ProductListPage from '../../components/products/ProductListPage';
import { entityUi } from '../../components/ui/entityUi';
import { cdsStore } from '../../lib/storage/cds';

export default function CdsList() {
  return (
    <ProductListPage
      store={cdsStore}
      ui={entityUi.cds}
      subtitle="Credit default swaps priced from a discount curve and a credit curve"
      basePath="/products/cds"
      entityPath="/v1/cds"
      kind="cds"
      pricedIdKey="cdsId"
      productSlug="cds"
      newLabel="New CDS"
    />
  );
}
