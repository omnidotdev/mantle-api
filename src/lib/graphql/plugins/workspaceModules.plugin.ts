import { EXPORTABLE } from "graphile-export";
import { gql, makeExtendSchemaPlugin } from "graphile-utils";

type Caller = {
  observer?: { id?: string } | null;
  organizationIds?: string[];
  organizations?: { id: string; roles: string[] }[];
};

/**
 * A workspace's modules (lib/modules): `workspaceModules` lists every module
 * with whether it is on and whether the workspace's plan offers it, for any
 * member. `setWorkspaceModule` turns an optional module on or off, for owners
 * and admins only; it is the only write to a workspace's modules. Core
 * modules are always on. Turning a module off keeps its data
 */
const WorkspaceModulesPlugin = makeExtendSchemaPlugin({
  typeDefs: gql`
		type WorkspaceModule {
			"""Module id, e.g. partners"""
			id: String!
			label: String!
			"""core (always on) or optional (each workspace turns it on)"""
			mode: String!
			"""Whether the module is on in this workspace"""
			enabled: Boolean!
			"""Whether the workspace can turn the module on"""
			available: Boolean!
			"""
			Why it cannot: plan (the workspace's plan does not include it) or
			dependency (a module it needs is off); null when available
			"""
			unavailableReason: String
		}

		input SetWorkspaceModuleInput {
			organizationId: String!
			moduleId: String!
			enabled: Boolean!
		}

		type SetWorkspaceModulePayload {
			"""The module after the change"""
			module: WorkspaceModule!
		}

		extend type Query {
			"""Every module, with whether it is on and available in the workspace"""
			workspaceModules(organizationId: String!): [WorkspaceModule!]!
		}

		extend type Mutation {
			"""
			Turn an optional module on or off. Owners and admins only. Turning on
			needs the plan to include the module and the modules it depends on to
			be on. Turning off keeps the module's data. Repeating a change changes
			nothing.
			"""
			setWorkspaceModule(
				input: SetWorkspaceModuleInput!
			): SetWorkspaceModulePayload
		}
	`,
  resolvers: {
    Query: {
      workspaceModules: EXPORTABLE(
        () =>
          async (
            _parent: unknown,
            args: { organizationId: string },
            context: Caller,
          ) => {
            const { dbPool } = await import("lib/db/db");
            const { assertWorkspaceAccess } = await import(
              "lib/graphql/workspaceAccess"
            );
            const { moduleStatus } = await import("lib/modules");

            assertWorkspaceAccess(context, args.organizationId);

            return moduleStatus(dbPool, args.organizationId);
          },
        [],
      ),
    },
    Mutation: {
      setWorkspaceModule: EXPORTABLE(
        () =>
          async (
            _parent: unknown,
            args: {
              input: {
                organizationId: string;
                moduleId: string;
                enabled: boolean;
              };
            },
            context: Caller,
          ) => {
            const { GraphQLError } = await import("graphql");
            const { dbPool } = await import("lib/db/db");
            const { assertWorkspaceAdmin } = await import("lib/authz");
            const { assertWorkspaceAccess } = await import(
              "lib/graphql/workspaceAccess"
            );
            const { ModuleChangeError, setModule } = await import(
              "lib/modules"
            );

            const { organizationId, moduleId, enabled } = args.input;
            assertWorkspaceAccess(context, organizationId);
            await assertWorkspaceAdmin(context, organizationId);

            try {
              return {
                module: await setModule(
                  dbPool,
                  organizationId,
                  moduleId,
                  enabled,
                ),
              };
            } catch (err) {
              if (err instanceof ModuleChangeError) {
                throw new GraphQLError(err.message, {
                  extensions: {
                    code: err.code,
                    ...(err.limit ? { limit: err.limit } : {}),
                  },
                });
              }
              throw err;
            }
          },
        [],
      ),
    },
  },
});

export default WorkspaceModulesPlugin;
