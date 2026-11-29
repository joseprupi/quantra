// FX forwards: the saved trades (`/v1/fx-forwards`, one stored row per trade:
// `{name, request}`), the FX spots they read (`/v1/fx-spots`) and the price
// route (`POST /v1/price/fx-forward`).
import type { components } from './_generated/orchestrator';
import { makeNamedCrudClient } from './crud';
import { orchestratorPost } from './orchestrator';
import type { OrchestratorResult } from './types';

type Schemas = components['schemas'];

export const FX_FORWARDS_PATH = '/v1/fx-forwards';

export const fxForwards = makeNamedCrudClient<
  Schemas['ProductCreate'],
  Schemas['ProductUpdate'],
  Schemas['ProductResponse'],
  Schemas['ListPage_ProductResponse']
>(FX_FORWARDS_PATH);

export type FxSpotResponse = Schemas['FxSpotResponse'];

export const fxSpots = makeNamedCrudClient<
  Schemas['FxSpotCreate'],
  Schemas['FxSpotUpdate'],
  Schemas['FxSpotResponse'],
  Schemas['ListPage_FxSpotResponse']
>('/v1/fx-spots');

export type FxForwardPriceRequest = Schemas['FxForwardPriceRequest'];
export type FxForwardPriceResponse = Schemas['FxForwardPriceResponse'];
export type FxForwardResult = Schemas['FxForwardResult'];
export type FxSpotRef = Schemas['FxSpotRef'];

export function priceFxForward(request: FxForwardPriceRequest): Promise<OrchestratorResult<FxForwardPriceResponse>> {
  return orchestratorPost<FxForwardPriceResponse>('/v1/price/fx-forward', request);
}
