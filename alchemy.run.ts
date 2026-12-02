import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Alchemy from "alchemy";
import { adopt } from "alchemy/AdoptPolicy";
import * as RemovalPolicy from "alchemy/RemovalPolicy";
import { renamedFrom } from "alchemy/Rename";
import * as Effect from "effect/Effect";

const APEX = "ianpascoe.com";
const LEGACY_APEX = "ianpascoe.dev";
const MAILBOX = "ian.g.pascoe@gmail.com";

const website = {
  astro: { output: "static" },
  assets: { notFoundHandling: "404-page" },
} as const;

export default Alchemy.Stack(
  "ianpascoe-dev",
  {
    providers: Cloudflare.providers(),
    state: Cloudflare.state(),
  },
  Effect.gen(function* () {
    const stage = yield* Alchemy.Stage;

    // Previews (pr-<n>) and personal stages (live_$USER, dev_$USER) get an
    // isolated Worker on workers.dev and nothing zone-level, so destroying
    // them can never touch the domains, DNS, email, or analytics.
    if (stage !== "prod") {
      const site = yield* Cloudflare.Website.Astro("Website", website);
      return { url: site.url };
    }

    // Both zones already exist on Cloudflare; take them over without creating
    // them. Zones are retained on destroy by default.
    const primaryZone = yield* Cloudflare.Zone.Zone("PrimaryZone", {
      name: APEX,
    }).pipe(adopt(true));

    const legacyZone = yield* Cloudflare.Zone.Zone("LegacyZone", {
      name: LEGACY_APEX,
    }).pipe(adopt(true), renamedFrom("Zone"));

    // Manual-snippet Web Analytics on the primary zone. Uses a distinct logical
    // ID so switching zones creates a fresh RUM site on ianpascoe.com instead
    // of keeping the old ianpascoe.dev site via an in-place update.
    const analytics = yield* Cloudflare.Rum.Site("PrimaryAnalytics", {
      zoneTag: primaryZone.zoneId,
      autoInstall: false,
    }).pipe(adopt(true));

    // Omitting domain.zoneId lets Alchemy resolve each hostname's zone by name,
    // attaching custom domains and 301 path+query-preserving redirect rules on
    // both ianpascoe.com (www) and ianpascoe.dev (apex + www).
    const site = yield* Cloudflare.Website.Astro("Website", {
      ...website,
      domain: {
        name: APEX,
        redirects: [`www.${APEX}`, LEGACY_APEX, `www.${LEGACY_APEX}`],
      },
      workersDev: false,
      env: { PUBLIC_CF_BEACON_TOKEN: analytics.siteToken },
    });

    // Mail is independent of the site: keep both domains forwarding even if
    // prod is destroyed.
    const mailbox = yield* Cloudflare.Email.Address("Mailbox", {
      email: MAILBOX,
    }).pipe(RemovalPolicy.retain());

    const primaryRouting = yield* Cloudflare.Email.Routing(
      "PrimaryEmailRouting",
      {
        zone: primaryZone.zoneId,
      },
    ).pipe(RemovalPolicy.retain());

    yield* Cloudflare.Email.Rule("PrimaryHiForward", {
      zone: primaryRouting.zoneId,
      name: `hi@${APEX} → ${MAILBOX}`,
      matchers: [{ type: "literal", field: "to", value: `hi@${APEX}` }],
      actions: [{ type: "forward", value: [mailbox.email] }],
    }).pipe(adopt(true), RemovalPolicy.retain());

    const legacyRouting = yield* Cloudflare.Email.Routing(
      "LegacyEmailRouting",
      {
        zone: legacyZone.zoneId,
      },
    ).pipe(renamedFrom("EmailRouting"), RemovalPolicy.retain());

    yield* Cloudflare.Email.Rule("LegacyHiForward", {
      zone: legacyRouting.zoneId,
      name: `hi@${LEGACY_APEX} → ${MAILBOX}`,
      matchers: [{ type: "literal", field: "to", value: `hi@${LEGACY_APEX}` }],
      actions: [{ type: "forward", value: [mailbox.email] }],
    }).pipe(renamedFrom("HiForward"), RemovalPolicy.retain());

    return {
      url: site.url,
      emailRouting: primaryRouting.status,
      legacyEmailRouting: legacyRouting.status,
      mailboxVerified: mailbox.verified,
    };
  }),
);
