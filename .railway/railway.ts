// Railway settings for this app, read by the Railway CLI (`railway config plan`
// and `railway config apply`). Railway doesn't read this file when it deploys.
//
// Until 2027-01-01 Railway still takes these from backend/railway.toml and
// frontend/railway.toml, so change both places together. The same values are saved
// on each service in Railway. Paths here start from the repository root.
//
// Read the plan before applying it. Applying removes a volume mount, and some
// other settings, that this file leaves out, so stop if the plan removes anything.
import { defineRailway, project, service, volume } from "railway/iac";

// The project holds the database too. A named partial only owns what is listed
// below. Without the name, applying this file could delete the database.
export const partial = "adepthood";

export default defineRailway(() => {
  // Holds the managed vault credentials. The name, region and size have to match
  // what Railway has, or the plan changes the volume.
  const secrets = volume("backend-volume", { region: "us-west2", sizeMB: 5000 });

  const backend = service("backend", {
    build: {
      builder: "DOCKERFILE",
      dockerfilePath: "backend/Dockerfile",
      watchPatterns: ["backend/**"],
    },
    volumeMounts: { "/run/adepthood-secrets": secrets },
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
    resources: [secrets, backend, frontend],
  });
});
