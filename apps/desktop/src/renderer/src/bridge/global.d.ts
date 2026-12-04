import type { ConfluxApi } from "./confluxApi";

declare global {
  interface Window {
    conflux: ConfluxApi;
  }
}
