import { requireNativeModule } from "expo";

export interface Info {
  readonly model: string;
  readonly android: string;
  readonly sdk: number;
  readonly abi: string;
  readonly cores: number;
  readonly ramMb: number;
  readonly ramFreeMb: number;
  readonly lowRam: boolean;
  readonly diskFreeMb: number;
  readonly strongBox: boolean;
}

export default requireNativeModule<{
  root(): string;
  info(): Info;
  asked(name: string): string | null;
  sinceStart(): number;
  memory(): { pssMb: number; nativeMb: number };
  files(): Record<string, number>;
  erase(name: string): boolean;
  write(name: string, text: string): void;
  read(name: string): string | null;
  log(text: string): void;
  kill(): void;
  damage(name: string, at: number, bytes: number): void;
  key(): { ms: number; hex: string };
}>("Bench");
