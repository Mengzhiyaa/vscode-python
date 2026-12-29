import { promises as fs } from 'fs';
import * as path from 'path';
import { isParentPath } from '../../common/externalDependencies';

// The creation script may print the physical workspace path while discovery
// uses the opened folder. Resolving the executable itself would lose venv links.
export async function workspaceEnvironmentPath(workspace: string, executable: string): Promise<string> {
    if (!path.isAbsolute(executable) || isParentPath(executable, workspace)) {
        return executable;
    }
    try {
        const physical = await fs.realpath(workspace);
        if (isParentPath(executable, physical)) {
            return path.join(workspace, path.relative(physical, executable));
        }
    } catch {
        // A workspace can disappear while its environment is being created.
    }
    return executable;
}
