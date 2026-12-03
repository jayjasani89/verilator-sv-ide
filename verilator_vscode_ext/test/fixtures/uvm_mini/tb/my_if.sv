interface my_if (input logic clk);
  logic [7:0] data;
  logic       valid;
  modport drv_mp (output data, output valid);
endinterface
