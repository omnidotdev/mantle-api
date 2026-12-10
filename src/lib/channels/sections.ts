import { describeError } from "./errors";

import type { SelectChannelConnection } from "lib/db/schema/channelConnection.table";
import type { ChannelAuth, ChannelProvider, ChannelSection } from "./types";

/** A shop section a listing should be in, by name, resolved to its channel id */
export type DesiredSection = {
  name: string;
  /** The section's channel id, or null when it cannot be set (yet) */
  id: string | null;
  /** Why the id is null, shown as a plan warning */
  unresolved?: string;
};

const label = (provider: string) =>
  `${provider.charAt(0).toUpperCase()}${provider.slice(1)}`;

const key = (name: string) => name.trim().toLowerCase();

/**
 * Resolve shop section names (as listing templates give them) to a
 * connection's section ids, reading the shop's sections once. A section the
 * shop lacks is created only when `create` is set (an applied sync, never a
 * dry run) and the connection was granted the provider's section scope;
 * otherwise it resolves to no id with the reason, so the plan warns instead
 * of failing the listing's other fields
 */
export const createSectionResolver = ({
  provider,
  connection,
  create,
}: {
  provider: ChannelProvider;
  connection: ChannelAuth & Pick<SelectChannelConnection, "scopes">;
  create: boolean;
}) => {
  const byKey = new Map<string, ChannelSection>();
  let loaded: Promise<string | null> | null = null;

  /** Load the shop's sections once; resolves to an error message on failure */
  const load = () => {
    loaded ??= (async () => {
      if (!provider.listSections) return null;
      try {
        for (const section of await provider.listSections(connection)) {
          byKey.set(key(section.name), section);
        }
        return null;
      } catch (err) {
        return describeError(err);
      }
    })();
    return loaded;
  };

  const canCreate =
    !!provider.createSection &&
    (!provider.sectionCreateScope ||
      (connection.scopes ?? []).includes(provider.sectionCreateScope));

  const resolve = async (name: string): Promise<DesiredSection> => {
    const channel = label(provider.name);
    if (!provider.listSections) {
      return {
        name,
        id: null,
        unresolved: `${channel} has no shop sections; section "${name}" skipped`,
      };
    }

    const loadError = await load();
    if (loadError) {
      return {
        name,
        id: null,
        unresolved: `could not read ${channel} shop sections: ${loadError}`,
      };
    }

    const existing = byKey.get(key(name));
    if (existing) return { name, id: existing.id };

    if (!canCreate || !provider.createSection) {
      const scope = provider.sectionCreateScope;
      return {
        name,
        id: null,
        unresolved: `section "${name}" does not exist on ${channel} yet${scope ? ` (needs ${scope} to create)` : ""}`,
      };
    }
    if (!create) {
      return {
        name,
        id: null,
        unresolved: `section "${name}" does not exist on ${channel} yet; an applied sync creates it`,
      };
    }

    try {
      const created = await provider.createSection(connection, name.trim());
      byKey.set(key(created.name), created);
      byKey.set(key(name), created);
      return { name, id: created.id };
    } catch (err) {
      return {
        name,
        id: null,
        unresolved: `could not create section "${name}" on ${channel}: ${describeError(err)}`,
      };
    }
  };

  /** Section names by id, of the sections read so far */
  const names = (): Map<string, string> =>
    new Map([...byKey.values()].map((section) => [section.id, section.name]));

  return { resolve, names };
};

export type SectionResolver = ReturnType<typeof createSectionResolver>;
