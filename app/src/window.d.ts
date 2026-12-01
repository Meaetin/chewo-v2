export {};
import type { WorkstationBridge } from "./shared/contracts";

declare global {
  interface Window {
    workstation: WorkstationBridge;
  }
}
