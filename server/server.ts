import { createApp, lakebase, server } from '@databricks/appkit';
import { setupTodoRoutes } from './routes/todo';

createApp({
  plugins: [
    lakebase(),
    server(),
  ],
  async onPluginsReady(appkit) {
    // Task-board data-access routes. Request authentication and Lakebase
    // token minting/refresh are handled by the platform and the lakebase
    // plugin — no secrets in source.
    setupTodoRoutes(appkit);
  },
}).catch(console.error);
