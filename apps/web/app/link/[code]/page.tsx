import { SiteHeader } from "../../components/site-header";
import { DeviceLinkClaim } from "./device-link-claim";

export const dynamic = "force-dynamic";

export default async function DeviceLinkPage({
    params,
    searchParams,
}: {
    params: Promise<{ code: string }>;
    searchParams: Promise<{ next?: string | string[] }>;
}) {
    const { code } = await params;
    const { next } = await searchParams;
    const nextPath = typeof next === "string" && isSitePath(next) ? next : "/";

    return (
        <div className="site">
            <SiteHeader current="home" />
            <main className="site-main site-main--narrow">
                <DeviceLinkClaim code={code} nextPath={nextPath} />
            </main>
        </div>
    );
}

/** Browsers also read "/\\evil.test" and "/<tab>/evil.test" as another site, so resolve the path the way they do. */
function isSitePath(path: string): boolean {
    const site = "http://site.invalid";
    return path.startsWith("/") && URL.canParse(path, site) && new URL(path, site).origin === site;
}
