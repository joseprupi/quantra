// Engine names the commodity forms offer (the engine's `Calendar` and
// `BusinessDayConvention` enums; a name the engine does not know is refused
// by the API with the field named).
export const COMMODITY_CALENDARS = [
  'WeekendsOnly',
  'NullCalendar',
  'UnitedStates',
  'UnitedStatesSettlement',
  'UnitedStatesNYSE',
  'UnitedStatesGovernmentBond',
  'UnitedStatesNERC',
  'UnitedKingdom',
  'TARGET',
  'Germany',
  'Switzerland',
  'Norway',
  'Canada',
  'Australia',
  'Japan',
  'Singapore',
  'HongKong',
  'China',
  'India',
  'Brazil',
] as const;

export const BUSINESS_DAY_CONVENTIONS = ['Following', 'ModifiedFollowing', 'Preceding', 'ModifiedPreceding', 'Unadjusted', 'HalfMonthModifiedFollowing', 'Nearest'] as const;

/** Options of a calendar select: the list, plus the current value when it is another engine name. */
export function calendarOptions(current: string | undefined): string[] {
  const list: string[] = [...COMMODITY_CALENDARS];
  if (current && !list.includes(current)) list.unshift(current);
  return list;
}
