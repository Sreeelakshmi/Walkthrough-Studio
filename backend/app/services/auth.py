from functools import lru_cache

import jwt
from fastapi import Header, HTTPException
from jwt import PyJWKClient

from ..config import get_neon_auth_base_url, get_neon_auth_jwks_url


@lru_cache(maxsize=1)
def _jwks_client(url: str) -> PyJWKClient:
    return PyJWKClient(url, cache_jwk_set=True, lifespan=300)


def require_neon_user(authorization: str | None = Header(default=None)) -> str:
    jwks_url = get_neon_auth_jwks_url()
    issuer = get_neon_auth_base_url()
    if not jwks_url or not issuer:
        raise HTTPException(status_code=503, detail="Neon Auth is not configured on this backend.")
    if not authorization or not authorization.startswith("Bearer "):
        raise HTTPException(status_code=401, detail="Sign in to continue.")

    token = authorization[len("Bearer "):].strip()
    try:
        signing_key = _jwks_client(jwks_url).get_signing_key_from_jwt(token)
        claims = jwt.decode(
            token,
            signing_key.key,
            algorithms=["EdDSA"],
            issuer=issuer,
            options={"require": ["sub", "iss", "exp"]},
        )
    except Exception as exc:
        raise HTTPException(status_code=401, detail="The sign-in token is invalid or expired.") from exc

    subject = claims.get("sub")
    if not isinstance(subject, str) or not subject:
        raise HTTPException(status_code=401, detail="The sign-in token has no user id.")
    return subject
