# One-shot bootstrap utility. Built with network access, run only on the
# private DiaryTrader network. It contains no application runtime secrets.
FROM node:20-alpine
RUN apk add --no-cache postgresql-client
WORKDIR /bootstrap
COPY db/bootstrap/ ./
ENTRYPOINT ["/bin/sh", "-ec"]
CMD ["sh ./bootstrap.sh"]
