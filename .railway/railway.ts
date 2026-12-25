// Railway settings for this app, read by the Railway CLI (`railway config plan`
// and `railway config apply`). Pushing this file changes nothing on Railway.
//
// backend/railway.toml and frontend/railway.toml still set these until this file
// is applied, so keep them the same until then. Railway stops reading those two
// files on 2027-01-01. Paths here start from the repository root, as they do there.
import { defineRailway, project, service } from "railway/iac";

// The project holds the database too. A named partial only owns the two
// services below, so applying this file can't delete the database. Don't remove it.
export const partial = "adepthood";

export default defineRailway(() => {
  const backend = service("backend", {
    build: {
      builder: "DOCKERFILE",
      dockerfilePath: "backend/Dockerfile",
      watchPatterns: ["backend/**"],
    },
    healthcheck: "/health",
    healthcheckTimeout: 30,
    deploy: { restartPolicyType: "ON_FAILURE", restartPolicyMaxRetries: 3 },
  });

  const frontend = service("frontend", {
    build: {
      builder: "DOCKERFILE",
      dockerfilePath: "frontend/Dockerfile",
      watchPatterns: ["frontend/**"],
    },
    healthcheck: "/",
    healthcheckTimeout: 30,
    deploy: { restartPolicyType: "ON_FAILURE", restartPolicyMaxRetries: 3 },
  });

  // Variables stay in Railway: this file never reads or writes them.
  return project("adepthood", {
    variables: { managed: false },
    resources: [backend, frontend],
  });
});
