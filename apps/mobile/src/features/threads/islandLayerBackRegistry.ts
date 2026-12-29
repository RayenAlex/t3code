const handlers = new Map<string, () => void>();

export function registerIslandLayerBackHandler(routeKey: string, handler: () => void) {
  handlers.set(routeKey, handler);
  return () => {
    if (handlers.get(routeKey) === handler) handlers.delete(routeKey);
  };
}

export function getIslandLayerBackHandler(routeKey: string) {
  return handlers.get(routeKey);
}
