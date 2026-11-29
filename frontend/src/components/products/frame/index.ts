// The trade page frame: every product editor is built from these pieces.
// See docs/portal-trade-page.md.
export { TradeLayout, TradeSection, FieldGrid, FullRow, SubHeading, Field, FieldNote, ReadOnlyValue, CheckField, OptionSelect, inputClass } from './layout';
export { default as PricingContextCard } from './PricingContextCard';
export { useTradeAsOf, type TradeAsOf } from './useTradeAsOf';
export { default as DatedSelect, type DatedOption } from './DatedSelect';
export { default as PriceBar, type PriceBarProps } from './PriceBar';
export { default as FlowsCard, type FlowsLeg } from './FlowsCard';
export { ScheduleFields, PaymentFields, NotionalField, DayCountField, DATE_GENERATION_LABELS, type ScheduleValue } from './ScheduleFields';
export { usePriceRun, type PriceRun } from './usePriceRun';
