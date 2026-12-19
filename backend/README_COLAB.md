# Google Colab GPU backend

Open [`Walkthrough_Colab_GPU_Backend.ipynb`](../notebooks/Walkthrough_Colab_GPU_Backend.ipynb) in Google Colab, select a GPU runtime, add the required Neon values in Colab Secrets, then run the notebook from top to bottom.

The notebook installs FastAPI, COLMAP, Nerfstudio, and gsplat; runs the API with `RECONSTRUCTION_BACKEND=colab`; verifies Neon Postgres, Auth configuration, and an Object Storage round trip; and publishes the API with a temporary Cloudflare Quick Tunnel. Copy its HTTPS URL to the app's **Backend URL** field, select **Colab**, and sign in with Neon Auth.

Required Colab Secrets: `DATABASE_URL`, `NEON_AUTH_BASE_URL`, `NEON_AUTH_JWKS_URL`, `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_ENDPOINT_URL_S3`, and `AWS_REGION`. Optional Neon metadata secrets: `NEON_BRANCH_ID`, `NEON_FUNCTION_HOST_SUFFIX`, `NEON_AI_GATEWAY_BASE_URL`, and `NEON_REALTIME_URL`. Add `GITHUB_TOKEN` only if the repository is private.

The Quick Tunnel URL and Colab runtime are temporary. Keep the runtime active while jobs run. The notebook never prints Neon secret values.
