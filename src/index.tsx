import { messages } from "./i18n";
import { syncForm, uploadForm } from "./forms";
import { definePlugin } from "@tau/plugins";
import { uploadWebDav } from "./upload";
import { createWebDavSyncProvider, bindWebDavTransport } from "./sync";

declare const __PLUGIN_META__: { id: string; name: string; version: string };

export default definePlugin({
  ...__PLUGIN_META__,
  i18n: messages,
  create: () => ({
    activate(context) {
      context.register(bindWebDavTransport(context.fetch));
      context.sync.register({
        ...{ background: "scoped-fetch-v1" as const },
        id: context.pluginId,
        name: "WebDAV",
        create: (config, sessionFetch = context.fetch) => createWebDavSyncProvider(config, sessionFetch),
      });
      context.upload.register({
        ...{ background: "scoped-fetch-v1" as const },
        id: context.pluginId,
        name: "WebDAV",
        upload: (file, config, signal, uploadFetch = context.fetch) =>
          uploadWebDav(uploadFetch, file, config, signal),
      });
      context.settings.register({
        id: "upload",
        title: "WebDAV",
        target: "upload",
        form: uploadForm,
      });
      context.settings.register({ id: "sync", title: "WebDAV", target: "sync", form: syncForm });
    },
  }),
});
