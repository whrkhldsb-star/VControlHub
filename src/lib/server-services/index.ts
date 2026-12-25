/** The services of a server: read them, read a service's log, file a change, watch the marked ones; and the one command builder. */
export { fileAgentServiceAction, fileServiceAction } from "./actions";
export { SERVICE_GROUPS, type ServiceGroup } from "./availability";
export { buildServiceCommand, serviceSystemOf, type ServiceHost } from "./commands";
export { overviewServerServices, readServiceLogLines, type ServiceLogLines, type ServiceOverview, type ServiceOverviewEntry } from "./overview";
export { findServicesServer, listServerServices, readServiceLog, SERVICE_READ_TIMEOUT_MS, type ServiceReadRefusal } from "./read";
export { isWindowsServiceName } from "./windows";
export { SERVICE_ACTIONS, type ManagedService, type ServiceAction, type ServiceActionFiled, type ServiceListDto, type ServiceLogDto } from "./types";
export { downServicesSentence, type DownService, type WatchStatus } from "./watch-state";
export {
  downWatchedServicesOf, listServiceWatches, markServiceWatch, serviceWatchIntervalMs, unmarkServiceWatch, watchedServicesOf, watchedServiceStatus,
} from "./watch-store";
export {
  MAX_WATCHES_PER_SERVER, type ServiceWatchDto, type ServiceWatchListDto, type ServiceWatchMarkedDto, type ServiceWatchRuleDto, type WatchedState,
} from "./watch-types";
