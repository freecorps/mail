import { createContext, use } from "react";

type DeviceLock = { enabled: boolean; locked: boolean; change: (next: boolean) => void };
export const Lock = createContext<DeviceLock>({ enabled: false, locked: false, change: () => {} });
export const useDeviceLock = () => use(Lock);
