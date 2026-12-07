import { app, routeQueryParams } from "./router";
import { createWorker } from "./worker";

export default createWorker(app, routeQueryParams);
