import { joinSession } from "@microsoft/copilot-sdk/extension";
import { CopilotClient, RuntimeConnection } from "@microsoft/copilot-sdk";
import { createContextPrune } from "./runtime.mjs";
import { createSdkGenerator, findCliPath } from "./generation.mjs";

let session;
const extension = createContextPrune(() => session, {
  restartAfterReduction: true,
  generate: createSdkGenerator(async (options) => {
    const path = await findCliPath();
    if (RuntimeConnection.forStdio) {
      return new CopilotClient({ ...options, connection: RuntimeConnection.forStdio({ path }) });
    }
    const { workingDirectory, baseDirectory, logLevel, ...rest } = options;
    return new CopilotClient({
      ...rest, runtime: RuntimeConnection.forSpawnedStdio({ path, workingDirectory, baseDirectory }),
      observability: { logLevel },
    });
  }),
});
session = await joinSession(extension);
void extension.onReady();
