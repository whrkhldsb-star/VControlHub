/** The services of a server: read them, read a service's log, file a change; and the one command builder. */
export { fileServiceAction } from "./actions";
export { buildServiceCommand, serviceSystemOf, type ServiceHost } from "./commands";
export { findServicesServer, listServerServices, readServiceLog, SERVICE_READ_TIMEOUT_MS, type ServiceReadRefusal } from "./read";
export { isWindowsServiceName } from "./windows";
export { SERVICE_ACTIONS, type ManagedService, type ServiceAction, type ServiceActionFiled, type ServiceListDto, type ServiceLogDto } from "./types";
