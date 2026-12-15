ARG ENGINE_IMAGE
ARG ACCOUNT_FIRST=2001
ARG ACCOUNT_LAST=2256
ARG FETCHER_UID=2300

FROM ${ENGINE_IMAGE} AS helper
ARG ACCOUNT_FIRST
ARG ACCOUNT_LAST
ARG FETCHER_UID
USER root
RUN apt-get update && apt-get install -y --no-install-recommends gcc libc6-dev && rm -rf /var/lib/apt/lists/*
COPY vm/account/yce-account.c /tmp/
RUN gcc -O2 -Wall -Wextra -Werror -DACCOUNT_FIRST=${ACCOUNT_FIRST} -DACCOUNT_LAST=${ACCOUNT_LAST} -DFETCHER_UID=${FETCHER_UID} -o /tmp/yce-account /tmp/yce-account.c

FROM ${ENGINE_IMAGE}
ARG ACCOUNT_FIRST
ARG ACCOUNT_LAST
ARG FETCHER_UID
USER root
RUN apt-get update && apt-get install -y --no-install-recommends socat iproute2 nftables e2fsprogs \
  && rm -rf /var/lib/apt/lists/*
RUN uid=${ACCOUNT_FIRST}; while [ $uid -le ${ACCOUNT_LAST} ]; do \
      name=$(printf 'yca%02d' $((uid - ${ACCOUNT_FIRST} + 1))); \
      groupadd -g $uid $name && useradd -u $uid -g $uid -M -d /nonexistent -s /usr/sbin/nologin $name || exit 1; \
      uid=$((uid + 1)); \
    done \
  && echo "${ACCOUNT_FIRST} ${ACCOUNT_LAST}" > /etc/yce-account-users
RUN { [ ${FETCHER_UID} -lt ${ACCOUNT_FIRST} ] || [ ${FETCHER_UID} -gt ${ACCOUNT_LAST} ]; } \
  && groupadd -g ${FETCHER_UID} ycfetch && useradd -u ${FETCHER_UID} -g ${FETCHER_UID} -M -d /nonexistent -s /usr/sbin/nologin ycfetch \
  && echo "${FETCHER_UID}" > /etc/yce-fetcher-user
COPY --from=helper /tmp/yce-account /usr/local/libexec/yce-account
RUN chown root:yce /usr/local/libexec/yce-account && chmod 4750 /usr/local/libexec/yce-account
COPY --chmod=755 vm/boot/init.sh /vm/init.sh
RUN mkdir /app /out && rm -f /.dockerenv
