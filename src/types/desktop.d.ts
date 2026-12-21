import type { ZeroDesktopAPI } from "../../shared/contracts/desktop";

export type { ZeroDesktopAPI };

declare global {
  interface Window {
    zeroDesktop?: ZeroDesktopAPI;
  }
}
