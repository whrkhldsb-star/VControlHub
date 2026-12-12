/** Decimal text carries counters that cannot be represented exactly by JSON numbers. */
export type CounterDto = number | string;
export type NetworkCounters = { iface: string; rxBytes: CounterDto; txBytes: CounterDto };

export function counterDto(value: bigint | number): CounterDto {
  const numeric = Number(value);
  return Number.isSafeInteger(numeric) ? numeric : value.toString();
}

/** Parse the original token before a float conversion can round a 64-bit NIC counter. */
export function parseNetworkCounter(token: string): CounterDto {
  if (/^\d{1,20}$/.test(token)) return counterDto(BigInt(token));
  const value = Number.parseFloat(token);
  return Number.isFinite(value) ? Math.trunc(value) : 0;
}

/** Byte counts are integral even when a collector supplies a fractional reading. */
export function trafficBytes(value: CounterDto): bigint {
  return typeof value === "number" ? BigInt(Math.max(0, Math.trunc(value))) : BigInt(value);
}
