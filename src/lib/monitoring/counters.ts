import { serializeBigInt, type JsonInteger } from "@/lib/format/bigint-json";

/** Decimal text carries counters that cannot be represented exactly by JSON numbers. */
export type CounterDto = JsonInteger;
export type NetworkCounters = { iface: string; rxBytes: CounterDto; txBytes: CounterDto };

export function counterDto(value: bigint | number): CounterDto {
  if (typeof value === "number" && !Number.isSafeInteger(value)) return value.toString();
  return serializeBigInt(value);
}

/** Parse the original token before a float conversion can round a 64-bit NIC counter. */
export function parseNetworkCounter(token: string): CounterDto {
  if (/^\d{1,20}$/.test(token)) return counterDto(BigInt(token));
  const value = Number.parseFloat(token);
  return Number.isFinite(value) ? Math.trunc(value) : 0;
}

/** Skip malformed interfaces but parse the original decimal tokens for valid counters. */
export function parseDeviceCounters(iface: string, rx: string, tx: string): NetworkCounters | null {
  if (!Number.isFinite(Number(rx)) || !Number.isFinite(Number(tx))) return null;
  return { iface, rxBytes: parseNetworkCounter(rx), txBytes: parseNetworkCounter(tx) };
}

/** Byte counts are integral even when a collector supplies a fractional reading. */
export function trafficBytes(value: CounterDto): bigint {
  return typeof value === "number" ? BigInt(Math.max(0, Math.trunc(value))) : BigInt(value);
}
