// Copyright (c) Microsoft Corporation. All rights reserved.
// Licensed under the MIT License.

import { realpathSync } from 'fs';
import * as path from 'path';

/** Use the folder URI's path when a creation subprocess reports the resolved cwd. */
export function useWorkspacePath(envPath: string | undefined, workspacePath: string): string | undefined {
    if (!envPath) {
        return undefined;
    }
    try {
        // Match the OS-resolved cwd, including Windows junctions under an 8.3 short path.
        const physicalWorkspace = realpathSync.native(workspacePath);
        if (physicalWorkspace === workspacePath) {
            return envPath;
        }
        const relative = path.relative(physicalWorkspace, envPath);
        if (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`)) {
            return path.join(workspacePath, relative);
        }
    } catch {
        // The workspace may have been removed while the subprocess was running.
    }
    return envPath;
}
