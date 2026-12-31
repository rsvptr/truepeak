import { inflateRawSync } from "node:zlib";

/**
 * The Info frame and the first 16 bytes of the audio frame after it, from files
 * LAME wrote (`whole`) and from the same files cut with `ffmpeg -c copy` (`cut`).
 * Deflated, because an Info frame is mostly zeros.
 */
const HEADS = {
  "MPEG 1 stereo": {
    whole: "+/+7gIEQ8MxLywdS/AwMrH8Z2MPiGJhYObh4+YVExKVk5BRV1DR19AyMzSysbR2cXD28fPyDQsKjYuISU9Iys/MKissqqmobmlvbu3r7J02dPnPO/IVLlq1cvW7j5q07du89cPjo8VNnz1+6cv3mnfsPHz97+frdx89ff/z+C7LXJ7Es2cxYz1AP2TEqrAvANNAdpjwSTgwDBf7/LkhhYGAylgk8KpHAoMkAAA==",
    cut: "+/+7gIEQ8MxLywdS/AwMjNoMjPkRDMysHNy8AkKi4lKy8koq6po6eoYmZpbWdg7Orh7evgFBoeFRsfFJKemZOXmFJWWV1XUNza0d3b0TJk2dPmvu/EVLlq9cs27jlm07d+87cPjoidNnL1y6ev3W3fuPnjx/+ebdxy/ffv7+B7LXJ7Es2cxYz1APm6OA7gg+oKXHMFDg/++CFB5GZmGZ8JsvpY3UGAA=",
  },
  "MPEG 1 mono": {
    whole: "+//b4QADOvDMS8sHUvwMDKx/GZhXezAwsXJw8fILiYhLycgpqqhp6ugZGJtZWNs6OLl6ePn4B4WER8XEJaakZWbnFRSXVVbXNjS3tnf19k+aOn3mnPkLlyxbuXrdxs1bd+zee+Dw0eOnzp6/dOX6zTv3Hz5+9vL1u4+fv/74/Rdkr09iWbKZsZ6hHrJjVFgXgGmgO7T9briA2f9/GxxhYGCXKHQWSWxglOADAA==",
    cut: "+//b4QADOvDMS8sHUvwMDIzaDAzbjzEws3Fw8woIiUpIycorqahr6ugbmphZWts5OLt5ePsGBIWGR8XGJ6WkZ+bkF5aUVVbXNTS3dXT3Tpg0dfqsufMXLVm+cs26jVu27dy978DhYydOn71w6er1W3fvP3ry/OWbdx+/fPv5+x/IXp/EsjQGnGD7sTPtVhPAzP+/jY68ZOCUiE5sX+LpKN8JAA==",
  },
  "MPEG 2 stereo": {
    whole: "+/+5gAEDeOal5QMpfgYG1n8MzKufMjCxcnDx8guJiEvJyCmqqGnq6BkYm1lY2zo4uXp4+fgHhYRHxcQlpqRlZucVFJdVVNU2NLW2d/X0T5oybeaceQuXLFuxet2GzVt37Np74NCR46fOnL905drNO/cePn724vW7D5++/vj1F2SvT2JZspmxnqEesmNUmD+AaaA7QtJPlILZ/z8npDBw3Eh0sVjMw8DFIAUA",
    cut: "+/+5gAEDeOal5QMpfgYGRh0Ghh3JDCxsnDx8gsJiEtKyCkqqGlq6+kYm5pY29o4ubp7efgHBoRHRsQlJqelZOflFJeWVNXWNzW0d3X0TJk+dMWvu/EVLl69as37jlm07d+87ePjYidNnL1y6euPW3fuPnjx/+ebdxy/ffv7+B7LXJ7EsjQEn2JG8USCgH8z8/zkpRZjH4H4sk60yT6cHGwA=",
  },
  "MPEG 2 mono": {
    whole: "+/+54AADDHjmpeUDKX4GBtZ/DIzX/BiYWTm4efmFRMWlZOUVVdQ1dfQMjc0srW0dnF09vH39g0LDo2LiE1PSM7PzCovLKqtrG5pb27t6+ydNnT5zzvyFS5atXL1u4+atO3bvPXD46PFTZ89funL95p37Dx8/e/n63cfPX3/8/guy1yexLNnMWM9QjwEJqDB/ANNAd1wQPiWCLMXw/7PBEQa+DKPe+c4SDAyKBwA=",
    cut: "+/+54AADDHjmpeUDKX4GBkYdBoaYXgZWdi4efiERcUkZOUVlNQ1tXQNjUwsrW3snF3dPH//AkLDI6LiE5NSMrNyCotLyqpr6xpa2zu6+iZOnzZg9d8GipctXrV2/acv2nXv2HTx87MTpcxcuX71x6+79R0+ev3zz/uOXbz9//wPZ65NYlsaAE8T0Xjy70wpF6P9noyPPBQQ2HdLybJGR4zEFAA==",
  },
  "MPEG 2.5 stereo": {
    whole: "+//YgQEDeOal5QMpfgYGZgYGpuIDDEysHFy8AkIi4lIy8ooqapo6egbGZhbWdg5Orh5evgFBIeFRMfGJKWmZOXkFxWUV1XUNTa0dXb0TJk2ZPmvO/IVLlq1cs27D5m07du87cOjoiVNnL1y6cv3WnfsPnzx7+ebdh8/ffvz+B7LXJ7Es2cxYz1AP2TEqzBJgGuiOnzcNmBjwg/+PHVIYOCoYA04v6GHgvSAHAA==",
    cut: "+//YgQEDeOal5QMpfiCexsBQ7czAysHFyy8kIi4pI6eorKaho2toZGZubevg5Oru5eMfGBIWGR2XkJKamZWXX1xSUVVb39TS3tnTN3HytBmz5y5ctGz56jUbNm3dvmvP/oNHjp08fe7C5as3b927//jJi5dv33/68v3nn38ge30Sy9IYcIJqZ8YrYaEM+MH/x04p+4QmHgxjsDmc03NBCgA=",
  },
  "MPEG 2.5 mono": {
    whole: "+//Y4QADDHjmpeUDKX4GBmYGBkYrDwZmVg5uXgEhUXEpWXlFFXVNHX1DYzNLaztHZ1cPb9+AoNDwqNj4xJT0zJz8wuKyyuq6hqbWjq7eCZOmTJ81Z/7CJctWrlm3YfO2Hbv3HTh09MSpsxcuXbl+6879h0+evXzz7sPnbz9+/wPZ65NYlmxmrGeox4AEVJglwDTQHYv3+/xjIA78f6xwhIH3ANvUXkeg9qZQAA==",
    cut: "+//Y4QADDHjmpeUDKX4gnsbAYMfJwMbFzS8gIiopJSevrKqhpatvZGJuaWPn6Ozm4e0bEBQaHhUTn5ialpWdX1BSWllVV9/c2tHV2z9pyvSZc+YtXLxsxeq1GzZt3b5rz4GDR4+dOn3+wpWrN2/de/D46YtXb99/+vL9559/IHt9EsvSGHACO07L14a/GIgD/x8rHHkg8lJpzwkPt4SQm0kA",
  },
};

export const mp3Heads = Object.entries(HEADS).map(([label, { whole, cut }]) => ({
  label,
  whole: new Uint8Array(inflateRawSync(Buffer.from(whole, "base64"))),
  cut: new Uint8Array(inflateRawSync(Buffer.from(cut, "base64"))),
}));
