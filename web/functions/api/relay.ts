interface RelayEnv {
  RELAYER_SECRET?: string;
}

export const onRequestPost = async (context: { env: RelayEnv }): Promise<Response> => {
  if (!context.env.RELAYER_SECRET) {
    return new Response(
      JSON.stringify({
        error: "RELAYER_SECRET not configured on Pages; falling back to Testnet Friendbot ephemeral relayer.",
      }),
      {
        status: 501,
        headers: { "content-type": "application/json; charset=utf-8" },
      },
    );
  }

  return new Response(
    JSON.stringify({
      error: "Hosted relay signing is reserved for the standalone Worker relayer.",
    }),
    {
      status: 501,
      headers: { "content-type": "application/json; charset=utf-8" },
    },
  );
};
