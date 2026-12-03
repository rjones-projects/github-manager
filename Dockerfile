# IDP GitHub Manager on Alpine: Node.js, Terraform and git (to fetch the github_repository module).
#
#   docker build -t idp-github-manager .
#   docker run --rm -p 4300:4300 -e GITHUB_TOKEN -v idp-github-manager:/work idp-github-manager

ARG NODE_VERSION=22

FROM node:${NODE_VERSION}-alpine

# The github_repository module needs Terraform 1.16.5 or later.
ARG TERRAFORM_VERSION=1.17.2
ARG TARGETARCH=amd64

RUN apk add --no-cache git ca-certificates \
 && apk add --no-cache --virtual .fetch curl unzip \
 && cd /tmp \
 && zip="terraform_${TERRAFORM_VERSION}_linux_${TARGETARCH}.zip" \
 && curl -fsSLO "https://releases.hashicorp.com/terraform/${TERRAFORM_VERSION}/${zip}" \
 && curl -fsSLO "https://releases.hashicorp.com/terraform/${TERRAFORM_VERSION}/terraform_${TERRAFORM_VERSION}_SHA256SUMS" \
 && grep " ${zip}\$" "terraform_${TERRAFORM_VERSION}_SHA256SUMS" | sha256sum -c - \
 && unzip -o "${zip}" terraform -d /usr/local/bin \
 && rm -f /tmp/terraform_* \
 && apk del .fetch \
 && terraform version

WORKDIR /app
COPY package.json server.js ./
COPY lib ./lib
COPY public ./public
COPY data/sample.json ./data/sample.json
COPY docker/entrypoint.sh /usr/local/bin/entrypoint.sh
RUN chmod +x /usr/local/bin/entrypoint.sh \
 && mkdir -p /work && chown node:node /work

# The saved model and the Terraform folder (with its local state) live in /work: mount a volume there.
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=4300 \
    DATA_DIR=/work/data \
    TF_DIR=/work/terraform \
    TF_PLUGIN_CACHE_DIR=/work/.terraform.d/plugin-cache

USER node
VOLUME /work
EXPOSE 4300

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s \
  CMD wget -qO- "http://127.0.0.1:${PORT}/api/status" >/dev/null || exit 1

ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]
CMD ["node", "server.js"]
